import * as vscode from 'vscode';
import { t } from '../l10n';

export const SCHEME = 'sftp-file-sync';

export interface RemoteLocation {
  folder: string;
  server: string;
}

/** O Servidor vai na query: a autoridade da URI não preserva maiúsculas. */
export function remoteUri(location: RemoteLocation, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path, query: JSON.stringify(location) });
}

export interface RemoteReader {
  stat(location: RemoteLocation, path: string): Promise<{ size: number; mtime: number }>;
  read(location: RemoteLocation, path: string): Promise<Uint8Array>;
}

/** Por enquanto só leitura, para o diff; o Navegador remoto vai ampliar. */
export class RemoteFsProvider implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;

  constructor(private readonly reader: RemoteReader) {}

  /** Faz o VS Code reler um arquivo que já esteja aberto. */
  refresh(uri: vscode.Uri): void {
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { size, mtime } = await this.reader.stat(location(uri), uri.path);
    return { type: vscode.FileType.File, ctime: 0, mtime: mtime * 1000, size };
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.reader.read(location(uri), uri.path);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }
  readDirectory(): never {
    throw vscode.FileSystemError.Unavailable(t('Not available yet.'));
  }
  createDirectory(uri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
  writeFile(uri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
  delete(uri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
  rename(uri: vscode.Uri): never {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}

function location(uri: vscode.Uri): RemoteLocation {
  return JSON.parse(uri.query) as RemoteLocation;
}
