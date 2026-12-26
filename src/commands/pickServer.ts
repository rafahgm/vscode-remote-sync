import * as vscode from 'vscode';
import type { Config, Server } from '../config/types';
import { t } from '../l10n';

/** undefined se a pessoa fechar a lista. */
export async function pickServer(config: Config, current?: Server): Promise<Server | undefined> {
  const items = [...config.servers]
    .sort((a, b) => Number(b === current) - Number(a === current))
    .map((server) => ({ label: server.name, description: server === current ? t('default') : undefined, server }));
  return (await vscode.window.showQuickPick(items, { placeHolder: t('Choose the Server') }))?.server;
}
