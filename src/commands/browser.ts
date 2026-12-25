import { posix } from 'node:path';
import * as vscode from 'vscode';
import { reportError, type App } from '../app';
import { remoteLocation, remotePath, remoteUri, SCHEME } from '../browser/remoteFsProvider';
import type { BrowserNode } from '../browser/remoteTree';
import { readConfig } from '../config/readConfig';
import { t } from '../l10n';
import { toLocalPaths } from '../paths/mapping';
import { transfer } from './transfer';

type Entry = Extract<BrowserNode, { type: 'entry' }>;

const uriOf = ({ folder, server, path }: Entry) => remoteUri({ folder, server }, path);

/** Renomear ou apagar com edições pendentes as perderia. */
function assertSaved(entry: Entry): void {
  const unsaved = vscode.workspace.textDocuments.find((document) => {
    if (!document.isDirty || document.uri.scheme !== SCHEME) return false;
    const { folder, server } = remoteLocation(document.uri);
    const path = remotePath(document.uri);
    const inside = path === entry.path || path.startsWith(`${entry.path}/`);
    return folder === entry.folder && server === entry.server && inside;
  });
  if (unsaved) throw new Error(t('Save or close "{0}" first.', posix.basename(unsaved.uri.path)));
}

export async function deleteEntry(app: App, entry?: Entry): Promise<void> {
  if (!entry) return;
  try {
    assertSaved(entry);
    const name = posix.basename(entry.path);
    const what = entry.link
      ? t('Only the link is removed, not what it points to.')
      : entry.kind === 'directory'
        ? t('The folder and everything inside it will be removed.')
        : '';
    const confirm = t('Delete');
    const choice = await vscode.window.showWarningMessage(
      t('Delete "{0}" from {1}?', name, entry.server),
      { modal: true, detail: [entry.path, what, t('This cannot be undone.')].filter(Boolean).join('\n') },
      confirm,
    );
    if (choice !== confirm) return;
    await app.remoteFs.delete(uriOf(entry), { recursive: true });
  } catch (error) {
    reportError(error);
    app.browser.refresh(); // Uma pasta pode ter sido apagada pela metade.
  }
}

export async function renameEntry(app: App, entry?: Entry): Promise<void> {
  if (!entry) return;
  try {
    assertSaved(entry);
    const current = posix.basename(entry.path);
    const name = await vscode.window.showInputBox({
      prompt: t('New name for "{0}" on {1}', current, entry.server),
      value: current,
      validateInput: (value) =>
        value === '' || value === '.' || value === '..' || /[/\0]/.test(value) ? t('Invalid name.') : undefined,
    });
    if (name === undefined || name === current) return;
    // validateInput só vale na interface.
    if (name === '' || name === '.' || name === '..' || /[/\0]/.test(name)) throw new Error(t('Invalid name.'));
    const location = { folder: entry.folder, server: entry.server };
    const target = remoteUri(location, posix.join(posix.dirname(entry.path), name));
    if (await app.remoteFs.exists(target)) throw new Error(t('"{0}" already exists.', name));
    // Pelo WorkspaceEdit, as abas abertas passam a apontar para o novo nome.
    const edit = new vscode.WorkspaceEdit();
    edit.renameFile(uriOf(entry), target, { overwrite: false });
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(t('Could not rename "{0}".', current));
    app.browser.refresh();
  } catch (error) {
    reportError(error);
  }
}

/** Download pelo Navegador: o mesmo fluxo do Explorer, com as mesmas Exclusões e Conflitos. */
export async function downloadEntry(app: App, entry?: Entry): Promise<void> {
  if (!entry) return;
  try {
    const folder = vscode.Uri.file(entry.folder);
    const server = (await readConfig(folder))?.servers.find((s) => s.name === entry.server);
    if (!server) throw new Error(t('Server "{0}" is no longer configured.', entry.server));
    const paths = toLocalPaths(server, entry.path);
    if (!paths.length) throw new Error(t('No Mapping of "{0}" covers "{1}".', server.name, entry.path));
    const path =
      paths.length === 1
        ? paths[0]
        : await vscode.window.showQuickPick(paths, { placeHolder: t('Choose where to download in the project') });
    if (path === undefined) return;
    await transfer(app, 'download', { name: server.name }, vscode.Uri.joinPath(folder, path));
  } catch (error) {
    reportError(error);
  }
}
