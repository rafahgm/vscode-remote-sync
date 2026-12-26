import { posix, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { reportError, saveDirty, type App } from '../app';
import { CONFIG_PATH, readConfig } from '../config/readConfig';
import { defaultServer, findDefault } from '../config/parseConfig';
import type { Config, Server } from '../config/types';
import { log } from '../log';
import { exclusionFilter } from '../paths/exclusions';
import { toRemotePath } from '../paths/mapping';
import { collect, type Direction } from '../transfer/collect';
import { transferAll, type Summary } from '../transfer/executor';
import { localSide } from '../transfer/fs';
import { resolveSingle, showDiff } from './conflicts';
import { pickServer } from './pickServer';
import { t } from '../l10n';

/** Os textos de cada sentido. É uma função porque o tradutor só existe depois da ativação. */
function words(direction: Direction, server: string) {
  return direction === 'upload'
    ? {
        name: 'Upload',
        title: (what: string) => t('Uploading {0} to {1}', what, server),
        route: t('Upload to {0}', server),
        done: (path: string) => t('{0} uploaded to {1}', path, server),
        count: (n: number) => t('{0} uploaded', n),
        nothing: (what: string) => t('Nothing to upload in {0}.', what),
        cancelled: t('Upload cancelled.'),
      }
    : {
        name: 'Download',
        title: (what: string) => t('Downloading {0} from {1}', what, server),
        route: t('Download from {0}', server),
        done: (path: string) => t('{0} downloaded from {1}', path, server),
        count: (n: number) => t('{0} downloaded', n),
        nothing: (what: string) => t('Nothing to download in {0}.', what),
        cancelled: t('Download cancelled.'),
      };
}

/** true pergunta o Servidor; um nome usa aquele; false usa o padrão. */
type ServerChoice = boolean | { name: string };

/** `selected` vem preenchido quando há vários itens marcados no Explorer. */
export async function transfer(
  app: App,
  direction: Direction,
  choose: ServerChoice,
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
    const context = await prepare(app, uri ? [uri] : [], false);
    if (!context) return;
    const { server, project, paths } = context;
    const remotePath = toRemotePath(server, paths[0]);
    if (!remotePath) throw new Error(t('No Mapping of "{0}" covers "{1}".', server.name, paths[0]));
    const { session, remote } = await app.environment('upload', project, server);
    const entry = await session.guard(remote.stat(remotePath));
    if (entry?.kind !== 'file') throw new Error(t('"{0}" does not exist on {1} as a file.', paths[0], server.name));
    await showDiff(app, {
      folder: project,
      server: server.name,
      item: { localPath: paths[0], remotePath },
    });
  } catch (error) {
    reportError(error);
  }
}

async function prepare(app: App, uris: vscode.Uri[], choose: ServerChoice) {
  if (!uris.length || uris.some((u) => u.scheme !== 'file')) {
    throw new Error(t('Open or select a local file or folder.'));
  }
  const folder = vscode.workspace.getWorkspaceFolder(uris[0]);
  const other = (u: vscode.Uri) => vscode.workspace.getWorkspaceFolder(u)?.uri.toString() !== folder?.uri.toString();
  if (!folder || uris.some(other)) throw new Error(t('Select items from a single open project.'));
  const config = await loadOrCreateConfig(folder);
  if (!config) return undefined;
  const chosen = app.chosenServer(folder.uri.fsPath);
  const server =
    typeof choose === 'object'
      ? config.servers.find((s) => s.name === choose.name)
      : choose
        ? await pickServer(config, findDefault(config, chosen))
        : defaultServer(config, chosen);
  if (!server) return undefined;
  const project = folder.uri.fsPath;
  const paths = uris.map((u) => relative(project, u.fsPath).split(sep).join(posix.sep));
  return { folder, project, paths, server, exclude: [...config.exclude, ...server.exclude] };
}

async function run(app: App, direction: Direction, choose: ServerChoice, uris: vscode.Uri[]): Promise<void> {
  const context = await prepare(app, uris, choose);
  if (!context) return;
  const { folder, project, paths, server, exclude } = context;
  const text = words(direction, server.name);

  // No Download o item pode não existir mais no projeto; aí segue o fluxo de lote.
  const single = uris.length === 1 && (await localSide.stat(uris[0].fsPath))?.kind === 'file';
  if (single && exclusionFilter(exclude)(paths[0])) {
    void vscode.window.showWarningMessage(`SFTP File Sync: ${t('"{0}" is in the Exclusions.', paths[0])}`);
    return;
  }
  if (single && !toRemotePath(server, paths[0])) {
    throw new Error(t('No Mapping of "{0}" covers "{1}".', server.name, paths[0]));
  }
  // Também no Download: assim o que ainda não foi salvo conta como mudança local.
  await saveDirty(project, paths, exclusionFilter(exclude));

  const what = uris.length === 1 ? paths[0] || folder.name : t('{0} items', uris.length);
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: text.title(what),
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
        if (collected.unmapped) throw new Error(t('No Mapping of "{0}" covers the selection.', server.name));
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
    void vscode.window.showInformationMessage(`SFTP File Sync: ${text.cancelled}`);
    return;
  }
  const { collected, summary } = result;
  if (!summary) {
    void vscode.window.showInformationMessage(`SFTP File Sync: ${text.nothing(what)}`);
    return;
  }

  for (const item of [...summary.transferred, ...summary.identical]) {
    app.conflicts.remove(project, server.name, item.localPath);
  }
  const lost = result.connectionLost
    ? t('The connection was lost: {0} file(s) failed and {1} were not started.', summary.errors.length, summary.notStarted)
    : undefined;
  summary.errors.push(...collected.errors);
  logSummary(direction, server, summary);
  if (collected.unmapped) log().warn(t('{0} file(s) outside any Mapping.', collected.unmapped));

  const conflicts = summary.conflicts.map((c) => ({ ...c, folder: project, server: server.name, direction }));
  if (single) {
    if (lost) throw new Error(lost);
    if (summary.errors.length) throw new Error(`${paths[0]}: ${summary.errors[0].message}`);
    if (summary.notStarted) void vscode.window.showInformationMessage(`SFTP File Sync: ${text.cancelled}`);
    else if (conflicts.length) await resolveSingle(app, conflicts[0]);
    else {
      const status = summary.transferred.length
        ? text.done(paths[0])
        : t('{0} is already identical on {1}', paths[0], server.name);
      vscode.window.setStatusBarMessage(`$(check) ${status}`, 5000);
    }
    return;
  }

  // Antes de qualquer erro: os Conflitos já encontrados não podem se perder.
  conflicts.forEach((c) => app.conflicts.add(c));
  report(text.route, text.count, summary, collected.unmapped);
  if (lost) throw new Error(lost);
}

function report(route: string, count: (n: number) => string, summary: Summary, unmapped: number): void {
  const parts = [count(summary.transferred.length), t('{0} identical', summary.identical.length)];
  if (summary.conflicts.length) parts.push(t('{0} Conflict(s)', summary.conflicts.length));
  if (summary.errors.length) parts.push(t('{0} error(s)', summary.errors.length));
  if (summary.notStarted) parts.push(t('{0} cancelled', summary.notStarted));
  if (unmapped) parts.push(t('{0} without Mapping', unmapped));
  const message = `SFTP File Sync: ${route}: ${parts.join(', ')}.`;
  const showConflicts = t('Show Conflicts');
  const showLog = t('Show log');

  const actions = [
    ...(summary.conflicts.length ? [showConflicts] : []),
    ...(summary.errors.length ? [showLog] : []),
  ];
  const show = actions.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
  // Sem await na notificação: o comando não deve ficar preso esperando um clique.
  void show(message, ...actions).then((choice) => {
    if (choice === showConflicts) void vscode.commands.executeCommand('sftpFileSync.conflicts.focus');
    if (choice === showLog) log().show();
  });
}

function logSummary(direction: Direction, server: Server, summary: Summary): void {
  const { name, count } = words(direction, server.name);
  for (const item of summary.transferred) log().info(`${name}: ${item.localPath} (${server.name}:${item.remotePath})`);
  for (const { item } of summary.conflicts) log().info(`${t('Conflict')}: ${item.localPath} (${server.name}).`);
  for (const { item, message } of summary.errors) log().error(`${item.localPath} (${server.name}:${item.remotePath}): ${message}`);
  if (summary.timeNotPreserved) {
    log().warn(t('Could not preserve the modification time of {0} file(s).', summary.timeNotPreserved));
  }
  log().info(`${server.name}: ${count(summary.transferred.length)}, ${t('{0} identical', summary.identical.length)}.`);
}

async function loadOrCreateConfig(folder: vscode.WorkspaceFolder): Promise<Config | undefined> {
  const config = await readConfig(folder.uri);
  if (config) return config;
  const create = t('Create configuration');
  if ((await vscode.window.showWarningMessage(`SFTP File Sync: ${t('{0} does not exist.', CONFIG_PATH)}`, create)) === create) {
    const file = vscode.Uri.joinPath(folder.uri, CONFIG_PATH);
    await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(TEMPLATE));
    await vscode.window.showTextDocument(file);
  }
  return undefined;
}

const TEMPLATE = `{
  "servers": [
    {
      "name": "staging",
      "default": true,
      "sshHost": "my-ssh-alias",
      "root": "/var/www",
      "mappings": [{ "local": ".", "remote": "." }]
    }
  ]
}
`;
