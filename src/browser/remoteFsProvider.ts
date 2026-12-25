import { posix } from 'node:path';
import type { Attributes, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import * as vscode from 'vscode';
import { t } from '../l10n';
import type { Session } from '../ssh/connectionPool';
import { call, isSafeName } from '../transfer/fs';

export const SCHEME = 'sftp-file-sync';

export interface RemoteLocation {
  folder: string;
  server: string;
}

export interface RemoteEntry {
  name: string;
  /** 'other' também cobre link quebrado. */
  kind: 'file' | 'directory' | 'other';
  link: boolean;
}

/**
 * O nome do Servidor é o primeiro item do caminho da URI, para aparecer nos breadcrumbs.
 * Quem identifica o Servidor continua sendo a query; a autoridade não preserva maiúsculas.
 */
export function remoteUri(location: RemoteLocation, path: string): vscode.Uri {
  const label = serverSegment(location);
  return vscode.Uri.from({ scheme: SCHEME, path: posix.join('/', label, path), query: JSON.stringify(location) });
}

/** Uma "/" no nome criaria um nível a mais. */
const serverSegment = ({ server }: RemoteLocation) => server.replaceAll('/', '\u2215');

/** O caminho no Servidor: o da URI sem o nome do Servidor. */
export function remotePath(uri: vscode.Uri): string {
  return uri.path.replace(/^\/[^/]*/, '') || '/';
}

export function remoteLocation(uri: vscode.Uri): RemoteLocation {
  return JSON.parse(uri.query) as RemoteLocation;
}

// Só com a URI, a mensagem do VS Code é a própria URI, sem dizer o que houve.
const fileNotFound = (uri: vscode.Uri) => vscode.FileSystemError.FileNotFound(t('Not found: {0}', remotePath(uri)));
const fileExists = (uri: vscode.Uri) => vscode.FileSystemError.FileExists(t('Already exists: {0}', remotePath(uri)));
const noPermissions = (uri: vscode.Uri) => vscode.FileSystemError.NoPermissions(t('Permission denied: {0}', remotePath(uri)));

const NO_SUCH_FILE = 2;
const PERMISSION_DENIED = 3;

const kindOf = ({ mode }: Stats | Attributes): RemoteEntry['kind'] => {
  const type = mode & 0o170000;
  return type === 0o100000 ? 'file' : type === 0o040000 ? 'directory' : 'other';
};
const isLink = ({ mode }: Stats | Attributes) => (mode & 0o170000) === 0o120000;

/** Os arquivos do Servidor, lidos e gravados diretamente. O Registro de transferência não é tocado. */
export class RemoteFsProvider implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;

  constructor(private readonly connect: (location: RemoteLocation) => Promise<Session>) {}

  /** Faz o VS Code reler um arquivo que já esteja aberto. */
  refresh(uri: vscode.Uri): void {
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return this.use(uri, async (sftp) => {
      const own = await lstat(sftp, remotePath(uri));
      if (!own) throw fileNotFound(uri);
      const target = isLink(own) ? await follow(sftp, remotePath(uri)) : own;
      const type = fileType(target ? kindOf(target) : 'other', isLink(own));
      const { size, mtime } = target ?? own;
      return { type, ctime: 0, mtime: mtime * 1000, size };
    });
  }

  /** O conteúdo de uma pasta, seguindo links para saber o que eles são. */
  list(uri: vscode.Uri): Promise<RemoteEntry[]> {
    // Acima do nome do Servidor só há ele: é o que o primeiro breadcrumb lista.
    if (uri.path === '/') {
      return Promise.resolve([{ name: serverSegment(remoteLocation(uri)), kind: 'directory', link: false }]);
    }
    return this.use(uri, async (sftp) => {
      const items = await readdir(sftp, remotePath(uri));
      return Promise.all(
        items.map(async ({ filename, attrs }): Promise<RemoteEntry> => {
          const link = isLink(attrs);
          // Um link que não dá para seguir não pode esconder o resto da pasta.
          const target = link ? await follow(sftp, posix.join(remotePath(uri), filename)).catch(() => undefined) : attrs;
          return { name: filename, kind: target ? kindOf(target) : 'other', link };
        }),
      );
    });
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return (await this.list(uri)).map((e) => [e.name, fileType(e.kind, e.link)]);
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.use(uri, (sftp) => call<Buffer>((done) => sftp.readFile(remotePath(uri), done)));
  }

  /**
   * Grava no próprio arquivo, o que mantém dono, permissões e links. Arquivo novo
   * segue a umask do Servidor.
   */
  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const existed = await this.use(uri, async (sftp) => {
      const current = await lstat(sftp, remotePath(uri));
      if (!current && !options.create) throw fileNotFound(uri);
      if (current && options.create && !options.overwrite) throw fileExists(uri);
      // O ssh2 converte em texto tudo o que não for Buffer.
      const data = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      await call<void>((done) => sftp.writeFile(remotePath(uri), data, (error) => done(error ?? undefined)));
      return Boolean(current);
    });
    this.fire(existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.use(uri, async (sftp) => {
      if (await lstat(sftp, remotePath(uri))) throw fileExists(uri);
      await call<void>((done) => sftp.mkdir(remotePath(uri), (error) => done(error ?? undefined)));
    });
    this.fire(vscode.FileChangeType.Created, uri);
  }

  /** Links são removidos, nunca seguidos: o que eles apontam fica. */
  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    await this.use(uri, async (sftp) => {
      const own = await lstat(sftp, remotePath(uri));
      if (!own) throw fileNotFound(uri);
      await remove(sftp, remotePath(uri), kindOf(own) === 'directory', options.recursive);
    });
    this.fire(vscode.FileChangeType.Deleted, uri);
  }

  async rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const source = remoteLocation(from);
    const target = remoteLocation(to);
    if (source.folder !== target.folder || source.server !== target.server) {
      throw vscode.FileSystemError.NoPermissions(t('Files cannot be moved between Servers.'));
    }
    await this.use(from, async (sftp) => {
      const current = await lstat(sftp, remotePath(to));
      if (current && !options.overwrite) throw fileExists(to);
      await call<void>((done) => {
        const callback = (error: Error | null | undefined) => done(error ?? undefined);
        // O rename do SFTP não substitui; a extensão do OpenSSH, sim.
        if (current) sftp.ext_openssh_rename(remotePath(from), remotePath(to), callback);
        else sftp.rename(remotePath(from), remotePath(to), callback);
      });
    });
    this.changes.fire([
      { type: vscode.FileChangeType.Deleted, uri: from },
      { type: vscode.FileChangeType.Created, uri: to },
    ]);
  }

  /** true se há algo neste caminho, ainda que seja um link quebrado. */
  exists(uri: vscode.Uri): Promise<boolean> {
    return this.use(uri, async (sftp) => Boolean(await lstat(sftp, remotePath(uri))));
  }

  private fire(type: vscode.FileChangeType, uri: vscode.Uri): void {
    this.changes.fire([{ type, uri }]);
  }

  private async use<T>(uri: vscode.Uri, operation: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    const session = await this.connect(remoteLocation(uri));
    try {
      return await session.guard(operation(session.sftp));
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === NO_SUCH_FILE) throw fileNotFound(uri);
      if (code === PERMISSION_DENIED) throw noPermissions(uri);
      throw error;
    }
  }
}

function fileType(kind: RemoteEntry['kind'], link: boolean): vscode.FileType {
  const type =
    kind === 'file' ? vscode.FileType.File : kind === 'directory' ? vscode.FileType.Directory : vscode.FileType.Unknown;
  return link ? type | vscode.FileType.SymbolicLink : type;
}

async function lstat(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  return missing(call<Stats>((done) => sftp.lstat(path, done)));
}

async function follow(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  return missing(call<Stats>((done) => sftp.stat(path, done)));
}

async function missing<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if ((error as { code?: unknown }).code === NO_SUCH_FILE) return undefined;
    throw error;
  }
}

async function readdir(sftp: SFTPWrapper, path: string): Promise<FileEntryWithStats[]> {
  const items = await call<FileEntryWithStats[]>((done) => sftp.readdir(path, done));
  // Nomes com "/" não existem de verdade e, ao apagar, poderiam alcançar outra pasta.
  return items.filter((i) => i.filename !== '.' && i.filename !== '..' && isSafeName(i.filename, 'linux'));
}

async function remove(sftp: SFTPWrapper, path: string, directory: boolean, recursive: boolean): Promise<void> {
  if (!directory) {
    await call<void>((done) => sftp.unlink(path, (error) => done(error ?? undefined)));
    return;
  }
  if (recursive) {
    // Os atributos do readdir descrevem o próprio item, então um link nunca é "pasta".
    for (const { filename, attrs } of await readdir(sftp, path)) {
      await remove(sftp, posix.join(path, filename), kindOf(attrs) === 'directory', true);
    }
  }
  await call<void>((done) => sftp.rmdir(path, (error) => done(error ?? undefined)));
}
