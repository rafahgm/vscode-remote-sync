import { posix, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { CONFIG_PATH, readConfig, reportError, saveDirty, type App } from '../app';
import { defaultServer } from '../config/parseConfig';
import type { Config, Server } from '../config/types';
import { log } from '../log';
import { exclusionFilter } from '../paths/exclusions';
import { toRemotePath } from '../paths/mapping';
import { collect, type Direction } from '../transfer/collect';
import { transferAll, type Summary } from '../transfer/executor';
import { localSide } from '../transfer/fs';
import { resolveSingle, showDiff } from './conflicts';
import { pickServer } from './pickServer';

const WORDS = {
  upload: { name: 'Upload', preposition: 'para', done: 'enviado', count: 'enviado(s)', nothing: 'enviar' },
  download: { name: 'Download', preposition: 'de', done: 'baixado', count: 'baixado(s)', nothing: 'baixar' },
};

/** `selected` vem preenchido quando há vários itens marcados no Explorer. */
export async function transfer(
  app: App,
  direction: Direction,
  choose: boolean,
  clicked?: vscode.Uri,
  selected?: vscode.Uri[],
): Promise<void> {
  try {
    const active = vscode.window.activeTextEditor?.document.uri;
    const uris = selected?.length ? selected : [clicked ?? active].filter((u) => u !== undefined);
    await run(app, direction, choose, uris);
  } catch (error) {
    reportError(error);
  }
}

/** Abre o diff entre um arquivo e o seu correspondente no Servidor padrão. */
export async function compare(app: App, clicked?: vscode.Uri): Promise<void> {
  try {
    const uri = clicked ?? vscode.window.activeTextEditor?.document.uri;
    const context = await prepare(uri ? [uri] : [], false);
    if (!context) return;
    const { server, project, paths } = context;
    const remotePath = toRemotePath(server, paths[0]);
    if (!remotePath) throw new Error(`Nenhum Mapeamento de "${server.name}" cobre "${paths[0]}".`);
    const { session, remote } = await app.environment('upload', project, server);
    const entry = await session.guard(remote.stat(remotePath));
    if (entry?.kind !== 'file') throw new Error(`"${paths[0]}" não existe em ${server.name} como arquivo.`);
    await showDiff(app, {
      folder: project,
      server: server.name,
      item: { localPath: paths[0], remotePath },
    });
  } catch (error) {
    reportError(error);
  }
}

async function prepare(uris: vscode.Uri[], choose: boolean) {
  if (!uris.length || uris.some((u) => u.scheme !== 'file')) {
    throw new Error('Abra ou selecione um arquivo ou pasta local.');
  }
  const folder = vscode.workspace.getWorkspaceFolder(uris[0]);
  const other = (u: vscode.Uri) => vscode.workspace.getWorkspaceFolder(u)?.uri.toString() !== folder?.uri.toString();
  if (!folder || uris.some(other)) throw new Error('Selecione itens de um único projeto aberto.');
  const config = await loadOrCreateConfig(folder);
  if (!config) return undefined;
  const server = choose ? await pickServer(config) : defaultServer(config);
  if (!server) return undefined;
  const project = folder.uri.fsPath;
  const paths = uris.map((u) => relative(project, u.fsPath).split(sep).join(posix.sep));
  return { folder, project, paths, server, exclude: [...config.exclude, ...server.exclude] };
}

async function run(app: App, direction: Direction, choose: boolean, uris: vscode.Uri[]): Promise<void> {
  const context = await prepare(uris, choose);
  if (!context) return;
  const { folder, project, paths, server, exclude } = context;
  const words = WORDS[direction];
  const route = `${words.name} ${words.preposition} ${server.name}`;

  // No Download o item pode não existir mais no projeto; aí segue o fluxo de lote.
  const single = uris.length === 1 && (await localSide.stat(uris[0].fsPath))?.kind === 'file';
  if (single && exclusionFilter(exclude)(paths[0])) {
    void vscode.window.showWarningMessage(`Remote Sync: "${paths[0]}" está nas Exclusões.`);
    return;
  }
  if (single && !toRemotePath(server, paths[0])) {
    throw new Error(`Nenhum Mapeamento de "${server.name}" cobre "${paths[0]}".`);
  }
  // Também no Download: assim o que ainda não foi salvo conta como mudança local.
  await saveDirty(project, paths, exclusionFilter(exclude));

  const what = uris.length === 1 ? paths[0] || folder.name : `${uris.length} itens`;
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `${words.name} de ${what} ${words.preposition} ${server.name}`,
      cancellable: true,
    },
    async (progress, token) => {
      const { environment, session, registro, remote } = await app.environment(direction, project, server);
      const shouldStop = () => token.isCancellationRequested || session.closed;
      const collected = await session.guard(
        collect({ direction, projectRoot: project, selected: paths, server, exclude, remote, shouldStop }),
      );
      collected.warnings.forEach((w) => log().warn(w));
      if (token.isCancellationRequested) return undefined;
      if (!collected.items.length && !collected.errors.length) {
        if (collected.unmapped) throw new Error(`Nenhum Mapeamento de "${server.name}" cobre a seleção.`);
        return { collected, summary: undefined };
      }
      try {
        const summary = await transferAll(collected.items, environment, {
          shouldStop,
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

  if (!result) {
    void vscode.window.showInformationMessage(`Remote Sync: ${words.name} cancelado.`);
    return;
  }
  const { collected, summary } = result;
  if (!summary) {
    void vscode.window.showInformationMessage(`Remote Sync: nada para ${words.nothing} em ${what}.`);
    return;
  }

  for (const item of [...summary.transferred, ...summary.identical]) {
    app.conflicts.remove(project, server.name, item.localPath);
  }
  const lost = result.connectionLost
    ? `A conexão caiu: ${summary.errors.length} arquivo(s) falharam e ${summary.notStarted} não foram iniciados.`
    : undefined;
  summary.errors.push(...collected.errors);
  logSummary(direction, server, summary);
  if (collected.unmapped) log().warn(`${collected.unmapped} arquivo(s) fora de qualquer Mapeamento.`);

  const conflicts = summary.conflicts.map((c) => ({ ...c, folder: project, server: server.name, direction }));
  if (single) {
    if (lost) throw new Error(lost);
    if (summary.errors.length) throw new Error(`${paths[0]}: ${summary.errors[0].message}`);
    if (summary.notStarted) void vscode.window.showInformationMessage(`Remote Sync: ${words.name} cancelado.`);
    else if (conflicts.length) await resolveSingle(app, conflicts[0]);
    else {
      const text = summary.transferred.length
        ? `${words.done} ${words.preposition} ${server.name}`
        : `já está igual em ${server.name}`;
      vscode.window.setStatusBarMessage(`$(check) ${paths[0]} ${text}`, 5000);
    }
    return;
  }

  // Antes de qualquer erro: os Conflitos já encontrados não podem se perder.
  conflicts.forEach((c) => app.conflicts.add(c));
  report(route, words.count, summary, collected.unmapped);
  if (lost) throw new Error(lost);
}

function report(route: string, count: string, summary: Summary, unmapped: number): void {
  const parts = [`${summary.transferred.length} ${count}`, `${summary.identical.length} igual(is)`];
  if (summary.conflicts.length) parts.push(`${summary.conflicts.length} Conflito(s)`);
  if (summary.errors.length) parts.push(`${summary.errors.length} erro(s)`);
  if (summary.notStarted) parts.push(`${summary.notStarted} cancelado(s)`);
  if (unmapped) parts.push(`${unmapped} sem Mapeamento`);
  const message = `Remote Sync: ${route}: ${parts.join(', ')}.`;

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

function logSummary(direction: Direction, server: Server, summary: Summary): void {
  const { name, count } = WORDS[direction];
  for (const item of summary.transferred) log().info(`${name}: ${item.localPath} (${server.name}:${item.remotePath})`);
  for (const { item } of summary.conflicts) log().info(`Conflito: ${item.localPath} (${server.name}).`);
  for (const { item, message } of summary.errors) log().error(`${item.localPath}: ${message}`);
  if (summary.timeNotPreserved) {
    log().warn(`Não foi possível preservar a data de ${summary.timeNotPreserved} arquivo(s).`);
  }
  log().info(`${server.name}: ${summary.transferred.length} ${count}, ${summary.identical.length} igual(is).`);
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
