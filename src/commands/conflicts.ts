import { join } from 'node:path';
import * as vscode from 'vscode';
import { readConfig, reportError, saveDirty, type App } from '../app';
import { remoteUri } from '../browser/remoteFsProvider';
import { conflictDates, type PendingConflict } from '../conflicts/conflictsView';
import { log } from '../log';
import { toRemotePath } from '../paths/mapping';
import { transferFile } from '../transfer/executor';

/** Transferência de um único arquivo em Conflito: decide na hora. Fechar a janela é pular. */
export async function resolveSingle(app: App, conflict: PendingConflict): Promise<void> {
  const download = conflict.direction === 'download';
  const action = download ? 'Sobrescrever local' : 'Sobrescrever';
  const where = download ? 'no projeto' : `em ${conflict.server}`;
  const choice = await vscode.window.showWarningMessage(
    `Conflito: "${conflict.item.localPath}" mudou ${where}.`,
    { modal: true, detail: conflictDates(conflict) },
    action,
    'Ver diff',
  );
  if (choice === action) await overwrite(app, conflict);
  else {
    app.conflicts.remove(conflict.folder, conflict.server, conflict.item.localPath);
    if (choice === 'Ver diff') {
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
      throw new Error('A configuração mudou desde o Conflito; transfira novamente.');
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
        `Remote Sync: "${item.localPath}" mudou de novo. Confira antes de sobrescrever.`,
      );
      return;
    }
    app.conflicts.remove(folder, server.name, item.localPath);
    const done = conflict.direction === 'upload' ? `enviado para ${server.name}` : `baixado de ${server.name}`;
    log().info(`Sobrescrito: ${item.localPath} ${done}.`);
    vscode.window.setStatusBarMessage(`$(check) ${item.localPath} ${done}`, 5000);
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
