import * as vscode from 'vscode';
import { App, reportError } from './app';
import { SCHEME } from './browser/remoteFsProvider';
import { deleteEntry, downloadEntry, renameEntry } from './commands/browser';
import { overwrite, showDiff, skip } from './commands/conflicts';
import { compare, transfer } from './commands/transfer';
import { CONFIG_PATH } from './config/readConfig';
import type { PendingConflict } from './conflicts/conflictsView';
import { DefaultServerStatus } from './defaultServerStatus';
import { setTranslator } from './l10n';

export function activate(context: vscode.ExtensionContext): void {
  setTranslator((message, ...args) => vscode.l10n.t(message, ...args));
  const app = new App(context);
  const status = new DefaultServerStatus(app);
  const command = vscode.commands.registerCommand;
  const watcher = vscode.workspace.createFileSystemWatcher(`**/${CONFIG_PATH}`);
  // A view só aparece em projetos que têm configuração.
  const configChanged = async () => {
    // Não usa findFiles: ele obedece ao files.exclude, e há quem esconda o .vscode.
    const found = await Promise.all(
      (vscode.workspace.workspaceFolders ?? []).map((folder) =>
        vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, CONFIG_PATH)).then(
          () => true,
          () => false,
        ),
      ),
    );
    await vscode.commands.executeCommand('setContext', 'sftpFileSync.hasConfig', found.includes(true));
    app.browser.refresh();
    await status.update();
  };
  void configChanged();
  context.subscriptions.push(
    { dispose: () => app.pool.dispose() },
    watcher,
    status,
    vscode.window.onDidChangeActiveTextEditor(() => status.update()),
    command('sftpFileSync.selectServer', () => status.select().catch(reportError)),
    watcher.onDidCreate(configChanged),
    watcher.onDidChange(configChanged),
    watcher.onDidDelete(configChanged),
    vscode.workspace.onDidChangeWorkspaceFolders(configChanged),
    vscode.window.registerTreeDataProvider('sftpFileSync.browser', app.browser),
    // Salvar não muda a árvore; só o que cria ou remove.
    app.remoteFs.onDidChangeFile((events) => {
      if (events.some((e) => e.type !== vscode.FileChangeType.Changed)) app.browser.refresh();
    }),
    command('sftpFileSync.browser.refresh', () => app.browser.refresh()),
    command('sftpFileSync.browser.download', (node) => downloadEntry(app, node)),
    command('sftpFileSync.browser.rename', (node) => renameEntry(app, node)),
    command('sftpFileSync.browser.delete', (node) => deleteEntry(app, node)),
    vscode.workspace.registerFileSystemProvider(SCHEME, app.remoteFs, { isCaseSensitive: true }),
    vscode.window.registerTreeDataProvider('sftpFileSync.conflicts', app.conflicts),
    ...(
      [
        ['upload', 'upload', false],
        ['uploadTo', 'upload', true],
        ['download', 'download', false],
        ['downloadFrom', 'download', true],
      ] as const
    ).map(([name, direction, choose]) =>
      command(`sftpFileSync.${name}`, (uri?: vscode.Uri, uris?: vscode.Uri[]) =>
        transfer(app, direction, choose, uri, uris),
      ),
    ),
    command('sftpFileSync.compare', (uri?: vscode.Uri) => compare(app, uri)),
    command('sftpFileSync.conflict.overwrite', (c: PendingConflict) => overwrite(app, c)),
    command('sftpFileSync.conflict.overwriteLocal', (c: PendingConflict) => overwrite(app, c)),
    command('sftpFileSync.conflict.diff', (c: PendingConflict) => showDiff(app, c)),
    command('sftpFileSync.conflict.skip', (c: PendingConflict) => skip(app, c)),
  );
}
