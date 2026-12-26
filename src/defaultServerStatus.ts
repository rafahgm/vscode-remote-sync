import * as vscode from 'vscode';
import type { App } from './app';
import { remoteLocation, SCHEME } from './browser/remoteFsProvider';
import { findDefault } from './config/parseConfig';
import { readConfig } from './config/readConfig';
import type { Config } from './config/types';
import { t } from './l10n';

/** O Servidor padrão na barra de status, onde cada pessoa escolhe o seu. */
export class DefaultServerStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('sftpFileSync.defaultServer', vscode.StatusBarAlignment.Left);
  private shown?: vscode.WorkspaceFolder;
  private latest = 0;

  constructor(private readonly app: App) {
    this.item.name = t('SFTP File Sync: default Server');
    this.item.command = 'sftpFileSync.selectServer';
  }

  dispose(): void {
    this.item.dispose();
  }

  async update(): Promise<void> {
    const request = ++this.latest;
    const found = await this.find();
    // Uma atualização mais nova já começou: esta não pode sobrepor o Servidor dela.
    if (request !== this.latest) return;
    this.shown = found?.folder;
    if (!found) return this.item.hide();

    const { folder, config } = found;
    const server = findDefault(config, this.app.chosenServer(folder.uri.fsPath));
    const project = (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? ` (${folder.name})` : '';
    this.item.text = `$(server) ${server?.name ?? t('Choose the Server')}${project}`;
    this.item.tooltip = t('Server used by Upload, Download and Compare. Click to change.');
    this.item.show();
  }

  async select(): Promise<void> {
    await this.update();
    const folder = this.shown;
    if (!folder) return;
    const config = await readConfig(folder.uri);
    if (!config) return;

    const path = folder.uri.fsPath;
    const current = findDefault(config, this.app.chosenServer(path));
    const fromConfig = findDefault(config);
    const items = config.servers.map((server) => ({
      label: server.name,
      description: [server === current ? t('current') : '', server.isDefault ? t('default in the configuration') : '']
        .filter(Boolean)
        .join(' · '),
      server,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      title: (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? folder.name : undefined,
      placeHolder: t('Choose the default Server'),
    });
    if (!picked) return;
    // Escolher o da configuração desfaz a escolha, para voltar a acompanhar o arquivo.
    await this.app.chooseServer(path, picked.server === fromConfig ? undefined : picked.label);
    this.app.browser.refresh();
    await this.update();
  }

  /** O projeto do editor ativo; sem um com configuração, o último mostrado ou o primeiro que tiver. */
  private async find(): Promise<{ folder: vscode.WorkspaceFolder; config: Config } | undefined> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    let uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme === SCHEME) uri = vscode.Uri.file(remoteLocation(uri).folder);
    const active = uri && vscode.workspace.getWorkspaceFolder(uri);
    for (const folder of new Set([active, this.shown, ...folders])) {
      if (!folder || !folders.some((f) => f.uri.toString() === folder.uri.toString())) continue;
      try {
        const config = await readConfig(folder.uri);
        if (config) return { folder, config };
      } catch {
        // Configuração inválida: os comandos e o Navegador remoto dizem o motivo.
        if (folder === active) return undefined;
      }
    }
    return undefined;
  }
}
