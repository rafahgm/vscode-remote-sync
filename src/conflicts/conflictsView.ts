import * as vscode from 'vscode';
import type { Direction } from '../transfer/collect';
import type { Conflict } from '../transfer/executor';
import { t } from '../l10n';

export interface PendingConflict extends Conflict {
  /** Pasta do projeto. */
  folder: string;
  server: string;
  direction: Direction;
}

/** Datas dos dois lados; no Download a origem é o Servidor. */
export function conflictDates(conflict: PendingConflict): string {
  const upload = conflict.direction === 'upload';
  const date = ({ mtime }: { mtime: number }) => new Date(mtime * 1000).toLocaleString(vscode.env.language);
  const remote = upload ? conflict.destination : conflict.source;
  const local = upload ? conflict.source : conflict.destination;
  return `${t('On the server: {0}', date(remote))}\n${t('Local: {0}', date(local))}`;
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
    const item = new vscode.TreeItem(conflict.item.localPath);
    item.id = key(conflict);
    const download = conflict.direction === 'download';
    item.description = `${conflict.server} · ${download ? 'Download' : 'Upload'}`;
    item.tooltip = conflictDates(conflict);
    item.iconPath = new vscode.ThemeIcon('warning');
    item.contextValue = `sftpFileSync.conflict.${conflict.direction}`;
    item.command = { command: 'sftpFileSync.conflict.diff', title: t('Show diff'), arguments: [conflict] };
    return item;
  }

  private changed(): void {
    void vscode.commands.executeCommand('setContext', 'sftpFileSync.hasConflicts', this.conflicts.size > 0);
    this.changes.fire();
  }
}
