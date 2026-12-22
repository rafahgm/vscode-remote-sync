import * as vscode from 'vscode';
import type { Conflict } from '../transfer/executor';

export interface PendingConflict extends Conflict {
  /** Pasta do projeto. */
  folder: string;
  server: string;
}

const key = (c: Pick<PendingConflict, 'folder' | 'server'> & { item: { localPath: string } }) =>
  JSON.stringify([c.folder, c.server, c.item.localPath]);

/** Os Conflitos à espera de decisão. Não sobrevivem ao fechamento da janela. */
export class ConflictsView implements vscode.TreeDataProvider<PendingConflict> {
  private readonly conflicts = new Map<string, PendingConflict>();
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;

  add(conflict: PendingConflict): void {
    this.conflicts.set(key(conflict), conflict);
    this.changed();
  }

  remove(folder: string, server: string, localPath: string): void {
    if (this.conflicts.delete(key({ folder, server, item: { localPath } }))) this.changed();
  }

  getChildren(element?: PendingConflict): PendingConflict[] {
    return element ? [] : [...this.conflicts.values()];
  }

  getTreeItem(conflict: PendingConflict): vscode.TreeItem {
    const date = (mtime: number) => new Date(mtime * 1000).toLocaleString('pt-BR');
    const item = new vscode.TreeItem(conflict.item.localPath);
    item.id = key(conflict);
    item.description = conflict.server;
    item.tooltip = `No servidor: ${date(conflict.destination.mtime)}\nLocal: ${date(conflict.source.mtime)}`;
    item.iconPath = new vscode.ThemeIcon('warning');
    item.contextValue = 'remoteSync.conflict';
    item.command = { command: 'remoteSync.conflict.diff', title: 'Ver diff', arguments: [conflict] };
    return item;
  }

  private changed(): void {
    void vscode.commands.executeCommand('setContext', 'remoteSync.hasConflicts', this.conflicts.size > 0);
    this.changes.fire();
  }
}
