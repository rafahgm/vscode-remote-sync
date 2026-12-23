import * as vscode from 'vscode';
import { App } from './app';
import { SCHEME } from './browser/remoteFsProvider';
import { overwrite, showDiff, skip } from './commands/conflicts';
import { compare, transfer } from './commands/transfer';
import type { PendingConflict } from './conflicts/conflictsView';

export function activate(context: vscode.ExtensionContext): void {
  const app = new App(context);
  const command = vscode.commands.registerCommand;
  context.subscriptions.push(
    { dispose: () => app.pool.dispose() },
    vscode.workspace.registerFileSystemProvider(SCHEME, app.remoteFs, { isReadonly: true, isCaseSensitive: true }),
    vscode.window.registerTreeDataProvider('remoteSync.conflicts', app.conflicts),
    ...(
      [
        ['upload', 'upload', false],
        ['uploadTo', 'upload', true],
        ['download', 'download', false],
        ['downloadFrom', 'download', true],
      ] as const
    ).map(([name, direction, choose]) =>
      command(`remoteSync.${name}`, (uri?: vscode.Uri, uris?: vscode.Uri[]) =>
        transfer(app, direction, choose, uri, uris),
      ),
    ),
    command('remoteSync.compare', (uri?: vscode.Uri) => compare(app, uri)),
    command('remoteSync.conflict.overwrite', (c: PendingConflict) => overwrite(app, c)),
    command('remoteSync.conflict.overwriteLocal', (c: PendingConflict) => overwrite(app, c)),
    command('remoteSync.conflict.diff', (c: PendingConflict) => showDiff(app, c)),
    command('remoteSync.conflict.skip', (c: PendingConflict) => skip(app, c)),
  );
}
