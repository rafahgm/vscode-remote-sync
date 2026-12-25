import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as vscode from 'vscode';
import { RemoteFsProvider, type RemoteLocation } from './browser/remoteFsProvider';
import { ConfigError, parseConfig } from './config/parseConfig';
import type { Config, Server } from './config/types';
import { ConflictsView } from './conflicts/conflictsView';
import { log } from './log';
import type { ConnectDependencies } from './ssh/connect';
import { ConnectionPool, type Session } from './ssh/connectionPool';
import { resolveConnection } from './ssh/resolveConnection';
import type { Direction } from './transfer/collect';
import { DestinationChanged, type TransferEnvironment } from './transfer/executor';
import { call, localSide, remoteSide } from './transfer/fs';
import { Registro } from './transfer/registro';
import { t } from './l10n';

export const CONFIG_PATH = '.vscode/sftp-file-sync.json';

/** O que os comandos compartilham. */
export class App {
  readonly pool: ConnectionPool;
  readonly conflicts = new ConflictsView();
  readonly remoteFs = new RemoteFsProvider({
    stat: (location, path) => this.statRemote(location, path),
    read: (location, path) => this.readRemote(location, path),
  });
  private readonly registros = new Map<string, Promise<Registro>>();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.pool = new ConnectionPool(dependencies(context));
  }

  async connect(server: Server): Promise<{ session: Session; address: string }> {
    const target = await resolveConnection(server.connection);
    const session = await this.pool.get(target);
    return { session, address: `${target.username}@${target.host}:${target.port}` };
  }

  registro(folder: string): Promise<Registro> {
    let registro = this.registros.get(folder);
    if (!registro) {
      const name = createHash('sha256').update(folder).digest('hex').slice(0, 24);
      const file = join(this.context.globalStorageUri.fsPath, 'registro', `${name}.json`);
      registro = Registro.load(file, (backup) =>
        log().warn(t('The transfer record was unreadable and was moved to {0}.', backup)),
      );
      this.registros.set(folder, registro);
      registro.catch(() => this.registros.delete(folder));
    }
    return registro;
  }

  /** Origem, destino e Registro de uma transferência, no sentido pedido. */
  async environment(direction: Direction, folder: string, server: Server) {
    const { session, address } = await this.connect(server);
    const registro = await this.registro(folder);
    const target = (path: string) => `${address}${path}`;
    const upload = direction === 'upload';
    const remote = remoteSide(session.sftp);
    const environment: TransferEnvironment = {
      source: upload ? localSide : remote,
      destination: upload ? remote : localSide,
      listDestination: upload,
      copy: upload
        ? // Sem "mode": arquivo novo segue a umask do servidor e o existente mantém as permissões.
          (from, to) => call<void>((done) => session.sftp.fastPut(from, to, (error) => done(error ?? undefined)))
        : (from, to, stillSame) => this.download(session, from, to, stillSame),
      // O Registro fala em local e remoto; o planejador, em origem e destino.
      records: {
        get(item) {
          const saved = registro.get(server.name, item.localPath, target(item.remotePath));
          if (!saved) return undefined;
          return upload
            ? { source: saved.local, destination: saved.remote }
            : { source: saved.remote, destination: saved.local };
        },
        set(item, { source, destination }) {
          registro.set(server.name, item.localPath, target(item.remotePath), {
            local: upload ? source : destination,
            remote: upload ? destination : source,
          });
        },
      },
    };
    return { environment, session, registro, remote };
  }

  /**
   * Baixa primeiro para um temporário: uma conexão que caia não deixa o arquivo local
   * pela metade. Escrever no próprio arquivo mantém permissões e links simbólicos.
   */
  private async download(session: Session, from: string, to: string, stillSame: () => Promise<boolean>) {
    const directory = join(this.context.globalStorageUri.fsPath, 'tmp');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, randomUUID());
    try {
      await session.guard(
        call<void>((done) => session.sftp.fastGet(from, temporary, (error) => done(error ?? undefined))),
      );
      if (!(await stillSame())) throw new DestinationChanged();
      await pipeline(createReadStream(temporary), createWriteStream(to));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async remoteSession(location: RemoteLocation) {
    const config = await readConfig(vscode.Uri.file(location.folder));
    const server = config?.servers.find((s) => s.name === location.server);
    if (!server) throw vscode.FileSystemError.Unavailable(t('Server "{0}" is no longer configured.', location.server));
    return (await this.connect(server)).session;
  }

  private async statRemote(location: RemoteLocation, path: string) {
    const session = await this.remoteSession(location);
    const entry = await session.guard(remoteSide(session.sftp).stat(path));
    if (!entry) throw vscode.FileSystemError.FileNotFound(path);
    return entry;
  }

  private async readRemote(location: RemoteLocation, path: string): Promise<Uint8Array> {
    const session = await this.remoteSession(location);
    return session.guard(call<Buffer>((done) => session.sftp.readFile(path, done)));
  }
}

/** Lida a cada uso, então mudanças no arquivo valem imediatamente. undefined se não existir. */
export async function readConfig(folder: vscode.Uri): Promise<Config | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, CONFIG_PATH));
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') throw error;
    return undefined;
  }
  return parseConfig(new TextDecoder().decode(bytes));
}

/** Salva os documentos alterados que estão no escopo, para não enviar a versão antiga. */
export async function saveDirty(
  project: string,
  paths: string[],
  isExcluded: (path: string) => boolean = () => false,
): Promise<void> {
  for (const document of vscode.workspace.textDocuments) {
    if (!document.isDirty || document.uri.scheme !== 'file') continue;
    const path = relative(project, document.uri.fsPath).split(sep).join(posix.sep);
    const inScope = paths.some((p) => p === '' || path === p || path.startsWith(`${p}/`));
    if (!inScope || path.startsWith('../') || isExcluded(path)) continue;
    if (!(await document.save())) throw new Error(t('Could not save "{0}".', path));
  }
}

export function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  log().error(message);
  const prefix = error instanceof ConfigError ? `${CONFIG_PATH}: ` : '';
  void vscode.window.showErrorMessage(`SFTP File Sync: ${prefix}${message}`);
}

function dependencies(context: vscode.ExtensionContext): ConnectDependencies {
  const id = (keyPath: string) => `passphrase:${keyPath}`;
  return {
    secrets: {
      get: (path) => context.secrets.get(id(path)),
      store: (path, value) => context.secrets.store(id(path), value),
      delete: (path) => context.secrets.delete(id(path)),
    },
    askPassphrase: (path) =>
      vscode.window.showInputBox({ prompt: t('Passphrase for key {0}', path), password: true, ignoreFocusOut: true }),
    confirmHost: async (host, type, fingerprint) => {
      const trust = t('Trust');
      const choice = await vscode.window.showWarningMessage(
        t('Host {0} is not known yet. Do you trust it?', host),
        { modal: true, detail: `${type}\n${fingerprint}` },
        trust,
      );
      return choice === trust;
    },
  };
}
