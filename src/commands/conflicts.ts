import { join } from 'node:path';
import * as vscode from 'vscode';
import { reportError, saveDirty, type App } from '../app';
import { readConfig } from '../config/readConfig';
import { remoteUri } from '../browser/remoteFsProvider';
import { conflictDates, type PendingConflict } from '../conflicts/conflictsView';
import { log } from '../log';
import { toRemotePath } from '../paths/mapping';
import { transferFile } from '../transfer/executor';
import { t } from '../l10n';

/** Transferência de um único arquivo em Conflito: decide na hora. Fechar a janela é pular. */
export async function resolveSingle(app: App, conflict: PendingConflict): Promise<void> {
  const download = conflict.direction === 'download';
  const action = download ? t('Overwrite local') : t('Overwrite');
  const diff = t('Show diff');
  const { localPath } = conflict.item;
  const choice = await vscode.window.showWarningMessage(
    download
      ? t('Conflict: "{0}" changed in the project.', localPath)
      : t('Conflict: "{0}" changed on {1}.', localPath, conflict.server),
    { modal: true, detail: conflictDates(conflict) },
    action,
    diff,
  );
  if (choice === action) await overwrite(app, conflict);
  else {
    app.conflicts.remove(conflict.folder, conflict.server, conflict.item.localPath);
    if (choice === diff) {
      app.conflicts.add(conflict);
      await showDiff(app, conflict);
    }
  }
}

export async function overwrite(app: App, conflict: PendingConflict): Promise<void> {
  try {
    const { folder, item } = conflict;
    const config = await readConfig(vscode.Uri.file(folder));
    const server = config?.servers.find((s) => s.name === conflict.server);
    if (!server || toRemotePath(server, item.localPath) !== item.remotePath) {
      app.conflicts.remove(folder, conflict.server, item.localPath);
      throw new Error(t('The configuration changed since the Conflict; transfer again.'));
    }

    // O lado local do diff é editável: o que foi mesclado ali precisa ser salvo. No
    // Download, salvar muda o destino, e o arquivo volta a ser Conflito.
    await saveDirty(folder, [item.localPath]);
    const { environment, session, registro } = await app.environment(conflict.direction, folder, server);
    const outcome = await session.guard(transferFile(item, environment, conflict.destination));
    await registro.save();
    if (outcome.status === 'conflict') {
      app.conflicts.add({ ...outcome, folder, server: server.name, direction: conflict.direction });
      void vscode.window.showWarningMessage(
        `SFTP File Sync: ${t('"{0}" changed again. Check it before overwriting.', item.localPath)}`,
      );
      return;
    }
    app.conflicts.remove(folder, server.name, item.localPath);
    const done =
      conflict.direction === 'upload'
        ? t('{0} uploaded to {1}', item.localPath, server.name)
        : t('{0} downloaded from {1}', item.localPath, server.name);
    log().info(t('Overwritten: {0}.', done));
    vscode.window.setStatusBarMessage(`$(check) ${done}`, 5000);
  } catch (error) {
    reportError(error);
  }
}

export async function showDiff(
  app: App,
  conflict: Pick<PendingConflict, 'folder' | 'server'> & { item: { localPath: string; remotePath: string } },
): Promise<void> {
  try {
    const { folder, server, item } = conflict;
    const remote = remoteUri({ folder, server }, item.remotePath);
    app.remoteFs.refresh(remote);
    await vscode.commands.executeCommand(
      'vscode.diff',
      remote,
      vscode.Uri.file(join(folder, item.localPath)),
      `${item.localPath}: ${server} ↔ local`,
    );
  } catch (error) {
    reportError(error);
  }
}

export function skip(app: App, conflict: PendingConflict): void {
  app.conflicts.remove(conflict.folder, conflict.server, conflict.item.localPath);
}
