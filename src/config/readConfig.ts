import * as vscode from 'vscode';
import { parseConfig } from './parseConfig';
import type { Config } from './types';

export const CONFIG_PATH = '.vscode/sftp-file-sync.json';

/** Lida a cada uso, então mudanças no arquivo valem imediatamente. undefined se não existir. */
export async function readConfig(folder: vscode.Uri): Promise<Config | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, CONFIG_PATH));
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') throw error;
    return undefined;
  }
  return parseConfig(new TextDecoder().decode(bytes));
}
