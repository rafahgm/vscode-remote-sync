import { posix } from 'node:path';
import * as vscode from 'vscode';
import { findDefault } from '../config/parseConfig';
import { readConfig } from '../config/readConfig';
import { t } from '../l10n';
import { log } from '../log';
import { remoteUri, type RemoteEntry, type RemoteFsProvider } from './remoteFsProvider';

export type BrowserNode =
  | { type: 'server'; folder: string; server: string; root: string; isDefault: boolean; project?: string }
  | { type: 'entry'; folder: string; server: string; path: string; kind: RemoteEntry['kind']; link: boolean }
  | { type: 'message'; text: string };

/** O Navegador remoto: os Servidores como raízes, cada um conectando só ao ser aberto. */
export class RemoteTree implements vscode.TreeDataProvider<BrowserNode> {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;

  constructor(
    private readonly files: RemoteFsProvider,
    private readonly chosenServer: (folder: string) => string | undefined,
  ) {}

  refresh(): void {
    this.changes.fire();
  }

  async getChildren(node?: BrowserNode): Promise<BrowserNode[]> {
    if (!node) return this.servers();
    if (node.type === 'message' || (node.type === 'entry' && node.kind !== 'directory')) return [];
    const { folder, server } = node;
    const path = node.type === 'server' ? node.root : node.path;
    try {
      const entries = await this.files.list(remoteUri({ folder, server }, path));
      return entries
        .sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
        .map(({ name, kind, link }) => ({
          type: 'entry', folder, server, path: posix.join(path, name), kind, link,
        }));
    } catch (error) {
      const text = (error as Error).message;
      log().error(`${server}:${path}: ${text}`);
      return [{ type: 'message', text }];
    }
  }

  private async servers(): Promise<BrowserNode[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const nodes: BrowserNode[] = [];
    for (const folder of folders) {
      try {
        const config = await readConfig(folder.uri);
        const current = config && findDefault(config, this.chosenServer(folder.uri.fsPath));
        for (const server of config?.servers ?? []) {
          nodes.push({
            type: 'server',
            folder: folder.uri.fsPath,
            server: server.name,
            root: server.root,
            isDefault: server === current,
            project: folders.length > 1 ? folder.name : undefined,
          });
        }
      } catch (error) {
        const prefix = folders.length > 1 ? `${folder.name}: ` : '';
        nodes.push({ type: 'message', text: `${prefix}${(error as Error).message}` });
      }
    }
    return nodes;
  }

  getTreeItem(node: BrowserNode): vscode.TreeItem {
    if (node.type === 'message') {
      const item = new vscode.TreeItem(node.text);
      item.tooltip = node.text;
      item.iconPath = new vscode.ThemeIcon('error');
      return item;
    }
    if (node.type === 'server') {
      const item = new vscode.TreeItem(node.server, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = JSON.stringify([node.folder, node.server]);
      item.description = [node.isDefault ? t('default') : '', node.project ?? ''].filter(Boolean).join(' · ');
      item.tooltip = `${node.server}: ${node.root}`;
      item.iconPath = new vscode.ThemeIcon('server');
      item.contextValue = 'sftpFileSync.server';
      return item;
    }
    const folder = node.kind === 'directory';
    const item = new vscode.TreeItem(
      posix.basename(node.path),
      folder ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    );
    item.id = JSON.stringify([node.folder, node.server, node.path]);
    // A URI leva só a pasta e o Servidor na query, sem os demais campos do nó.
    item.resourceUri = remoteUri({ folder: node.folder, server: node.server }, node.path);
    item.iconPath = folder ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    if (node.link) item.description = '↪';
    item.contextValue = `sftpFileSync.${folder ? 'directory' : 'file'}`;
    if (node.kind === 'file') {
      item.command = { command: 'vscode.open', title: t('Open'), arguments: [item.resourceUri] };
    }
    return item;
  }
}
