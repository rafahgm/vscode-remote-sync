import * as vscode from 'vscode';
import { App } from './app';
import { SCHEME } from './browser/remoteFsProvider';
import { overwrite, showDiff, skip } from './commands/conflicts';
import { compare, transfer } from './commands/transfer';
import type { PendingConflict } from './conflicts/conflictsView';
import { setTranslator } from './l10n';

export function activate(context: vscode.ExtensionContext): void {
  setTranslator((message, ...args) => vscode.l10n.t(message, ...args));
  const app = new App(context);
  const command = vscode.commands.registerCommand;
  context.subscriptions.push(
    { dispose: () => app.pool.dispose() },
    vscode.workspace.registerFileSystemProvider(SCHEME, app.remoteFs, { isReadonly: true, isCaseSensitive: true }),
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
