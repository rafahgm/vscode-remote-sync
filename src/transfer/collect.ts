import { join } from 'node:path';
import type { Server } from '../config/types';
import { exclusionFilter } from '../paths/exclusions';
import { coversMapping, toRemotePath } from '../paths/mapping';
import { localSide, type Side } from './fs';
import type { TransferItem } from './executor';
import { t } from '../l10n';

export type Direction = 'upload' | 'download';

export interface Collected {
  items: TransferItem[];
  /** Arquivos fora de qualquer Mapeamento. */
  unmapped: number;
  warnings: string[];
  /** Arquivos e pastas que não puderam ser lidos. */
  errors: { item: TransferItem; message: string }[];
}

export interface CollectRequest {
  direction: Direction;
  projectRoot: string;
  /** Caminhos relativos à raiz do projeto, com "/" ('' é o projeto inteiro). */
  selected: string[];
  server: Server;
  exclude: string[];
  /** Necessário no Download. */
  remote?: Side;
  shouldStop?(): boolean;
}

/**
 * Lista os arquivos a transferir. Percorre sempre por caminhos locais (e os traduz
 * para remotos), porque dois Mapeamentos podem apontar para a mesma pasta remota.
 */
export async function collect(request: CollectRequest): Promise<Collected> {
  const { direction, projectRoot, server } = request;
  const download = direction === 'download';
  const side = download ? request.remote! : localSide;
  const isExcluded = exclusionFilter(request.exclude);
  const items = new Map<string, TransferItem>();
  const warnings: string[] = [];
  const errors: Collected['errors'] = [];
  let unmapped = 0;

  const local = (path: string) => join(projectRoot, path);
  /** Onde ler no lado de origem; undefined acima dos Mapeamentos no Download. */
  const sourceOf = (path: string) => (download ? toRemotePath(server, path) : local(path));
  const fail = (path: string, message: string) =>
    errors.push({
      item: { localPath: path, sourcePath: '', destinationPath: '', remotePath: '' },
      message,
    });

  async function visit(path: string, ancestors: Set<string>, kind: string | undefined): Promise<void> {
    if ((path !== '' && isExcluded(path)) || request.shouldStop?.()) return;
    const remotePath = toRemotePath(server, path);

    if (kind === 'file') {
      if (!remotePath) unmapped++;
      else {
        const [sourcePath, destinationPath] = download ? [remotePath, local(path)] : [local(path), remotePath];
        items.set(path, { localPath: path, sourcePath, destinationPath, remotePath });
      }
      return;
    }
    if (kind !== 'directory') {
      warnings.push(t('Skipped (broken link or special file): {0}', path));
      return;
    }
    // Não desce em pastas que não levam a nenhum Mapeamento.
    if (!remotePath && !coversMapping(server, path)) return;

    const source = sourceOf(path);
    if (source === undefined) {
      for (const mapping of server.mappings) {
        if (path === '' || mapping.local.startsWith(`${path}/`)) await start(mapping.local);
      }
      return;
    }

    // Só os ancestrais: a mesma pasta alcançada por dois links deve ir pelos dois.
    const real = await side.realpath(source);
    if (ancestors.has(real)) {
      warnings.push(t('Skipped (symbolic link loop): {0}', path));
      return;
    }
    const inner = new Set(ancestors).add(real);
    for (const { name, entry, error } of (await side.list(source)) ?? []) {
      const child = path ? `${path}/${name}` : name;
      if (error) {
        if (!isExcluded(child)) fail(child, error);
      } else await safeVisit(child, inner, entry?.kind);
    }
  }

  /** Uma pasta ilegível não pode impedir a transferência do resto. */
  async function safeVisit(path: string, ancestors: Set<string>, kind: string | undefined): Promise<void> {
    try {
      await visit(path, ancestors, kind);
    } catch (error) {
      fail(path, (error as Error).message);
    }
  }

  /** Um ponto de partida: um item selecionado, ou um Mapeamento dentro dele. */
  async function start(path: string): Promise<void> {
    if (path !== '' && isExcluded(path)) return;
    try {
      const source = sourceOf(path);
      if (source === undefined) {
        if (coversMapping(server, path)) await safeVisit(path, new Set(), 'directory');
        else unmapped++;
        return;
      }
      const entry = await side.stat(source);
      if (!entry) {
        fail(path, download ? t('Does not exist on {0}.', server.name) : t('Does not exist in the project.'));
        return;
      }
      if (download) {
        const here = (await localSide.stat(local(path)))?.kind;
        if (here && here !== entry.kind) {
          fail(path, t('It is a folder on one side and a file on the other.'));
          return;
        }
      }
      await safeVisit(path, new Set(), entry.kind);
    } catch (error) {
      fail(path, (error as Error).message);
    }
  }

  for (const path of request.selected) await start(path);
  return { items: [...items.values()], unmapped, warnings, errors };
}
