import { join } from 'node:path';
import * as vscode from 'vscode';
import { readConfig, reportError, saveDirty, type App } from '../app';
import { remoteUri } from '../browser/remoteFsProvider';
import type { PendingConflict } from '../conflicts/conflictsView';
import { log } from '../log';
import { toRemotePath } from '../paths/mapping';
import { transferFile } from '../transfer/executor';

/** Upload de um único arquivo em Conflito: decide na hora. Fechar a janela é pular. */
export async function resolveSingle(app: App, conflict: PendingConflict): Promise<void> {
  const date = (mtime: number) => new Date(mtime * 1000).toLocaleString('pt-BR');
  const choice = await vscode.window.showWarningMessage(
    `Conflito: "${conflict.item.localPath}" mudou em ${conflict.server}.`,
    { modal: true, detail: `No servidor: ${date(conflict.destination.mtime)}\nLocal: ${date(conflict.source.mtime)}` },
    'Sobrescrever',
    'Ver diff',
  );
  if (choice === 'Sobrescrever') await overwrite(app, conflict);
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
    if (!server || toRemotePath(server, item.localPath) !== item.destinationPath) {
      app.conflicts.remove(folder, conflict.server, item.localPath);
      throw new Error('A configuração mudou desde o Conflito; faça o Upload novamente.');
    }

    // O lado local do diff é editável: o que foi mesclado ali precisa ir junto.
    await saveDirty(folder, [item.localPath]);
    const { environment, session, registro } = await app.uploadEnvironment(folder, server);
    const outcome = await session.guard(transferFile(item, environment, conflict.destination));
    await registro.save();
    if (outcome.status === 'conflict') {
      app.conflicts.add({ ...outcome, folder, server: server.name });
      void vscode.window.showWarningMessage(
        `Remote Sync: "${item.localPath}" mudou de novo no servidor. Confira antes de sobrescrever.`,
      );
      return;
    }
    app.conflicts.remove(folder, server.name, item.localPath);
    log().info(`Sobrescrito: ${item.localPath} → ${server.name}:${item.destinationPath}`);
    vscode.window.setStatusBarMessage(`$(check) ${item.localPath} enviado para ${server.name}`, 5000);
  } catch (error) {
    reportError(error);
  }
}

export async function showDiff(app: App, conflict: PendingConflict): Promise<void> {
  try {
    const { folder, server, item } = conflict;
    const remote = remoteUri({ folder, server }, item.destinationPath);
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
