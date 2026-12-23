import * as vscode from 'vscode';
import type { Config, Server } from '../config/types';

/** undefined se a pessoa fechar a lista. */
export async function pickServer(config: Config): Promise<Server | undefined> {
  const items = [...config.servers]
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((server) => ({ label: server.name, description: server.isDefault ? 'padrão' : undefined, server }));
  return (await vscode.window.showQuickPick(items, { placeHolder: 'Escolha o Servidor' }))?.server;
}
