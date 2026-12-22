import * as vscode from 'vscode';

export const SCHEME = 'remote-sync';

export interface RemoteLocation {
  folder: string;
  server: string;
}

/** O Servidor vai na query: a autoridade da URI não preserva maiúsculas. */
export function remoteUri(location: RemoteLocation, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path, query: JSON.stringify(location) });
}

type Read = (location: RemoteLocation, path: string) => Promise<{ content: Uint8Array; mtime: number }>;

/** Por enquanto só leitura, para o diff; o Navegador remoto vai ampliar. */
export class RemoteFsProvider implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;

  constructor(private readonly read: Read) {}

  /** Faz o VS Code reler um arquivo que já esteja aberto. */
  refresh(uri: vscode.Uri): void {
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { content, mtime } = await this.load(uri);
    return { type: vscode.FileType.File, ctime: 0, mtime: mtime * 1000, size: content.byteLength };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return (await this.load(uri)).content;
  }

  private load(uri: vscode.Uri) {
    return this.read(JSON.parse(uri.query) as RemoteLocation, uri.path);
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }
  readDirectory(): never {
    throw vscode.FileSystemError.Unavailable('Ainda não disponível.');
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
