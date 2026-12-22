import { createHash } from 'node:crypto';
import { join, posix, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { RemoteFsProvider, type RemoteLocation } from './browser/remoteFsProvider';
import { ConfigError, parseConfig } from './config/parseConfig';
import type { Config, Server } from './config/types';
import { ConflictsView } from './conflicts/conflictsView';
import { log } from './log';
import type { ConnectDependencies } from './ssh/connect';
import { ConnectionPool, type Session } from './ssh/connectionPool';
import { resolveConnection } from './ssh/resolveConnection';
import type { TransferEnvironment } from './transfer/executor';
import { call, localSide, remoteSide } from './transfer/fs';
import { Registro } from './transfer/registro';

export const CONFIG_PATH = '.vscode/remote-sync.json';

/** O que os comandos compartilham. */
export class App {
  readonly pool: ConnectionPool;
  readonly conflicts = new ConflictsView();
  readonly remoteFs = new RemoteFsProvider((location, path) => this.readRemote(location, path));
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
        log().warn(`O Registro de transferência estava ilegível e foi movido para ${backup}.`),
      );
      this.registros.set(folder, registro);
      registro.catch(() => this.registros.delete(folder));
    }
    return registro;
  }

  /** Ambiente de um Upload: origem local, destino no Servidor. */
  async uploadEnvironment(folder: string, server: Server) {
    const { session, address } = await this.connect(server);
    const registro = await this.registro(folder);
    const target = (path: string) => `${address}${path}`;
    const environment: TransferEnvironment = {
      source: localSide,
      destination: remoteSide(session.sftp),
      // Sem "mode": arquivo novo segue a umask do servidor e o existente mantém as permissões.
      copy: (from, to) => call<void>((done) => session.sftp.fastPut(from, to, (error) => done(error ?? undefined))),
      records: {
        get(item) {
          const saved = registro.get(server.name, item.localPath, target(item.destinationPath));
          return saved && { source: saved.local, destination: saved.remote };
        },
        set(item, { source, destination }) {
          registro.set(server.name, item.localPath, target(item.destinationPath), {
            local: source,
            remote: destination,
          });
        },
      },
    };
    return { environment, session, registro };
  }

  private async readRemote({ folder, server: name }: RemoteLocation, path: string) {
    const config = await readConfig(vscode.Uri.file(folder));
    const server = config?.servers.find((s) => s.name === name);
    if (!server) throw vscode.FileSystemError.Unavailable(`O Servidor "${name}" não está mais configurado.`);
    const { session } = await this.connect(server);
    const entry = await session.guard(remoteSide(session.sftp).stat(path));
    if (!entry) throw vscode.FileSystemError.FileNotFound(path);
    const content = await session.guard(call<Buffer>((done) => session.sftp.readFile(path, done)));
    return { content, mtime: entry.mtime };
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
    if (!(await document.save())) throw new Error(`Não foi possível salvar "${path}".`);
  }
}

export function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  log().error(message);
  const prefix = error instanceof ConfigError ? `${CONFIG_PATH}: ` : '';
  void vscode.window.showErrorMessage(`Remote Sync: ${prefix}${message}`);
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
      vscode.window.showInputBox({ prompt: `Passphrase da chave ${path}`, password: true, ignoreFocusOut: true }),
    confirmHost: async (host, type, fingerprint) => {
      const trust = 'Confiar';
      const choice = await vscode.window.showWarningMessage(
        `O host ${host} ainda não é conhecido. Confiar nele?`,
        { modal: true, detail: `${type}\n${fingerprint}` },
        trust,
      );
      return choice === trust;
    },
  };
}
