import * as vscode from 'vscode';
import { upload } from './commands/upload';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('remoteSync.upload', (uri?: vscode.Uri) => upload(context, uri)),
  );
}
