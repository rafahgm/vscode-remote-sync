import { posix, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { ConfigError, defaultServer, parseConfig } from '../config/parseConfig';
import type { Config } from '../config/types';
import { log } from '../log';
import { isExcluded } from '../paths/exclusions';
import { toRemotePath } from '../paths/mapping';
import { connect, type ConnectDependencies } from '../ssh/connect';
import { resolveConnection } from '../ssh/resolveConnection';
import type { FileState } from '../transfer/planner';
import { uploadFile } from '../transfer/uploadFile';

const CONFIG_PATH = '.vscode/remote-sync.json';

export async function upload(context: vscode.ExtensionContext, target?: vscode.Uri): Promise<void> {
  try {
    await uploadOne(context, target ?? vscode.window.activeTextEditor?.document.uri);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log().error(message);
    const prefix = error instanceof ConfigError ? `${CONFIG_PATH}: ` : '';
    void vscode.window.showErrorMessage(`Remote Sync: ${prefix}${message}`);
  }
}

async function uploadOne(context: vscode.ExtensionContext, uri: vscode.Uri | undefined): Promise<void> {
  if (!uri || uri.scheme !== 'file') throw new Error('Abra ou selecione um arquivo local para o Upload.');
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) throw new Error('O arquivo está fora do projeto aberto.');

  const config = await loadConfig(folder);
  if (!config) return;
  const server = defaultServer(config);

  const localPath = relative(folder.uri.fsPath, uri.fsPath).split(sep).join(posix.sep);
  if (isExcluded(localPath, [...config.exclude, ...server.exclude])) {
    void vscode.window.showWarningMessage(`Remote Sync: "${localPath}" está nas Exclusões.`);
    return;
  }
  const remotePath = toRemotePath(server, localPath);
  if (!remotePath) throw new Error(`Nenhum Mapeamento de "${server.name}" cobre "${localPath}".`);

  const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (document?.isDirty && !(await document.save())) throw new Error('Não foi possível salvar o arquivo.');
  if ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) {
    throw new Error('O Upload de pastas ainda não está disponível.');
  }

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Upload de ${localPath} para ${server.name}` },
    async () => {
      const connection = await resolveConnection(server.connection);
      const client = await connect(connection, dependencies(context));
      try {
        return await uploadFile(client, {
          localPath: uri.fsPath,
          remotePath,
          confirmOverwrite: (local, remote) => confirmOverwrite(server.name, localPath, local, remote),
        });
      } finally {
        client.end();
      }
    },
  );

  if (result.status === 'uploaded') {
    log().info(`Upload: ${localPath} → ${server.name}:${remotePath}`);
    if (!result.mtimePreserved) log().warn(`O servidor não permitiu preservar a data de ${remotePath}.`);
    vscode.window.setStatusBarMessage(`$(check) ${localPath} enviado para ${server.name}`, 5000);
  } else if (result.status === 'identical') {
    log().info(`Sem mudanças: ${localPath} já está igual em ${server.name}.`);
    vscode.window.setStatusBarMessage(`$(check) ${localPath} já está igual em ${server.name}`, 5000);
  } else {
    log().info(`Upload cancelado por Conflito: ${localPath} (${server.name}).`);
  }
}

/** Lida a cada comando, então mudanças no arquivo valem imediatamente. */
async function loadConfig(folder: vscode.WorkspaceFolder): Promise<Config | undefined> {
  const file = vscode.Uri.joinPath(folder.uri, CONFIG_PATH);
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(file);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') throw error;
    const create = 'Criar configuração';
    if ((await vscode.window.showWarningMessage(`Remote Sync: ${CONFIG_PATH} não existe.`, create)) === create) {
      await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(TEMPLATE));
      await vscode.window.showTextDocument(file);
    }
    return undefined;
  }
  return parseConfig(new TextDecoder().decode(bytes));
}

async function confirmOverwrite(server: string, path: string, local: FileState, remote: FileState) {
  const date = (state: FileState) => new Date(state.mtime * 1000).toLocaleString('pt-BR');
  const overwrite = 'Sobrescrever';
  const choice = await vscode.window.showWarningMessage(
    `Conflito: "${path}" é mais novo em ${server}.`,
    { modal: true, detail: `No servidor: ${date(remote)}\nLocal: ${date(local)}` },
    overwrite,
  );
  return choice === overwrite;
}

function dependencies(context: vscode.ExtensionContext): ConnectDependencies {
  const id = (keyPath: string) => `passphrase:${keyPath}`;
  return {
    secrets: {
      get: (path) => context.secrets.get(id(path)),
      store: (path, value) => context.secrets.store(id(path), value),
      delete: (path) => context.secrets.delete(id(path)),
    },
    askPassphrase: (path) =>
      vscode.window.showInputBox({ prompt: `Passphrase da chave ${path}`, password: true, ignoreFocusOut: true }),
    confirmHost: async (host, type, fingerprint) => {
      const trust = 'Confiar';
      const choice = await vscode.window.showWarningMessage(
        `O host ${host} ainda não é conhecido. Confiar nele?`,
        { modal: true, detail: `${type}\n${fingerprint}` },
        trust,
      );
      return choice === trust;
    },
  };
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
