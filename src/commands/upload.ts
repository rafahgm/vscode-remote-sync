import { posix, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { CONFIG_PATH, readConfig, reportError, saveDirty, type App } from '../app';
import { defaultServer } from '../config/parseConfig';
import type { Config } from '../config/types';
import { log } from '../log';
import { exclusionFilter } from '../paths/exclusions';
import { toRemotePath } from '../paths/mapping';
import { collectForUpload } from '../transfer/collect';
import { transferAll, type Summary } from '../transfer/executor';
import { resolveSingle } from './conflicts';

/** `selected` vem preenchido quando há vários itens marcados no Explorer. */
export async function upload(app: App, clicked?: vscode.Uri, selected?: vscode.Uri[]): Promise<void> {
  try {
    const active = vscode.window.activeTextEditor?.document.uri;
    const uris = selected?.length ? selected : [clicked ?? active].filter((u) => u !== undefined);
    await uploadAll(app, uris);
  } catch (error) {
    reportError(error);
  }
}

async function uploadAll(app: App, uris: vscode.Uri[]): Promise<void> {
  if (!uris.length || uris.some((u) => u.scheme !== 'file')) {
    throw new Error('Abra ou selecione um arquivo ou pasta local para o Upload.');
  }
  const folder = vscode.workspace.getWorkspaceFolder(uris[0]);
  const other = (u: vscode.Uri) => vscode.workspace.getWorkspaceFolder(u)?.uri.toString() !== folder?.uri.toString();
  if (!folder || uris.some(other)) {
    throw new Error('Selecione itens de um único projeto aberto.');
  }
  const config = await loadOrCreateConfig(folder);
  if (!config) return;
  const server = defaultServer(config);
  const exclude = [...config.exclude, ...server.exclude];
  const project = folder.uri.fsPath;
  const paths = uris.map((u) => relative(project, u.fsPath).split(sep).join(posix.sep));

  const single = uris.length === 1 && !((await vscode.workspace.fs.stat(uris[0])).type & vscode.FileType.Directory);
  if (single && exclusionFilter(exclude)(paths[0])) {
    void vscode.window.showWarningMessage(`Remote Sync: "${paths[0]}" está nas Exclusões.`);
    return;
  }
  if (single && !toRemotePath(server, paths[0])) {
    throw new Error(`Nenhum Mapeamento de "${server.name}" cobre "${paths[0]}".`);
  }
  await saveDirty(project, paths, exclusionFilter(exclude));

  const what = uris.length === 1 ? paths[0] || folder.name : `${uris.length} itens`;
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Upload de ${what} para ${server.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      const collected = await collectForUpload(project, paths, server, exclude);
      collected.warnings.forEach((w) => log().warn(w));
      if (!collected.items.length && !collected.errors.length) {
        if (collected.unmapped) throw new Error(`Nenhum Mapeamento de "${server.name}" cobre a seleção.`);
        return { collected, summary: undefined };
      }
      const { environment, session, registro } = await app.uploadEnvironment(project, server);
      try {
        const summary = await transferAll(collected.items, environment, {
          shouldStop: () => token.isCancellationRequested || session.closed,
          guard: session.guard,
          onDone: (done, total) => progress.report({ increment: 100 / total, message: `${done}/${total}` }),
        });
        // Se a conexão fechou depois de tudo terminar, não houve falha.
        const connectionLost = session.closed && summary.notStarted + summary.errors.length > 0;
        return { collected, summary, connectionLost };
      } finally {
        await registro.save();
      }
    },
  );

  const { collected, summary } = result;
  if (!summary) {
    void vscode.window.showInformationMessage(`Remote Sync: nada para enviar em ${what}.`);
    return;
  }

  for (const item of [...summary.transferred, ...summary.identical]) {
    app.conflicts.remove(project, server.name, item.localPath);
  }
  const lost = result.connectionLost
    ? `A conexão caiu: ${summary.errors.length} arquivo(s) falharam e ${summary.notStarted} não foram iniciados.`
    : undefined;
  summary.errors.push(...collected.errors);
  logSummary(server.name, summary);
  if (collected.unmapped) log().warn(`${collected.unmapped} arquivo(s) fora de qualquer Mapeamento.`);

  const conflicts = summary.conflicts.map((c) => ({ ...c, folder: project, server: server.name }));
  if (single) {
    if (lost) throw new Error(lost);
    if (summary.errors.length) throw new Error(summary.errors[0].message);
    if (summary.notStarted) void vscode.window.showInformationMessage('Remote Sync: Upload cancelado.');
    else if (conflicts.length) await resolveSingle(app, conflicts[0]);
    else {
      const text = summary.transferred.length ? `enviado para ${server.name}` : `já está igual em ${server.name}`;
      vscode.window.setStatusBarMessage(`$(check) ${paths[0]} ${text}`, 5000);
    }
    return;
  }

  // Antes de qualquer erro: os Conflitos já encontrados não podem se perder.
  conflicts.forEach((c) => app.conflicts.add(c));
  await report(server.name, summary, collected.unmapped);
  if (lost) throw new Error(lost);
}

async function report(server: string, summary: Summary, unmapped: number): Promise<void> {
  const parts = [`${summary.transferred.length} enviado(s)`, `${summary.identical.length} igual(is)`];
  if (summary.conflicts.length) parts.push(`${summary.conflicts.length} Conflito(s)`);
  if (summary.errors.length) parts.push(`${summary.errors.length} erro(s)`);
  if (summary.notStarted) parts.push(`${summary.notStarted} cancelado(s)`);
  if (unmapped) parts.push(`${unmapped} sem Mapeamento`);
  const message = `Remote Sync: Upload para ${server}: ${parts.join(', ')}.`;

  const actions = [
    ...(summary.conflicts.length ? ['Ver Conflitos'] : []),
    ...(summary.errors.length ? ['Ver log'] : []),
  ];
  const show = actions.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
  // Sem await na notificação: o comando não deve ficar preso esperando um clique.
  void show(message, ...actions).then((choice) => {
    if (choice === 'Ver Conflitos') void vscode.commands.executeCommand('remoteSync.conflicts.focus');
    if (choice === 'Ver log') log().show();
  });
}

function logSummary(server: string, summary: Summary): void {
  for (const item of summary.transferred) log().info(`Upload: ${item.localPath} → ${server}:${item.destinationPath}`);
  for (const { item } of summary.conflicts) log().info(`Conflito: ${item.localPath} (${server}).`);
  for (const { item, message } of summary.errors) log().error(`${item.localPath}: ${message}`);
  if (summary.timeNotPreserved) {
    log().warn(`O servidor não permitiu preservar a data de ${summary.timeNotPreserved} arquivo(s).`);
  }
  log().info(`${server}: ${summary.transferred.length} enviado(s), ${summary.identical.length} igual(is).`);
}

async function loadOrCreateConfig(folder: vscode.WorkspaceFolder): Promise<Config | undefined> {
  const config = await readConfig(folder.uri);
  if (config) return config;
  const create = 'Criar configuração';
  if ((await vscode.window.showWarningMessage(`Remote Sync: ${CONFIG_PATH} não existe.`, create)) === create) {
    const file = vscode.Uri.joinPath(folder.uri, CONFIG_PATH);
    await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(TEMPLATE));
    await vscode.window.showTextDocument(file);
  }
  return undefined;
}

const TEMPLATE = `{
  "servers": [
    {
      "name": "homologacao",
      "default": true,
      "sshHost": "alias-do-ssh-config",
      "root": "/var/www",
      "mappings": [{ "local": ".", "remote": "." }]
    }
  ]
}
`;
