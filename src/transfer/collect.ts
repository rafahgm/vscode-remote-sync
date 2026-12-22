import { join } from 'node:path';
import type { Server } from '../config/types';
import { exclusionFilter } from '../paths/exclusions';
import { coversMapping, toRemotePath } from '../paths/mapping';
import { localSide } from './fs';
import type { TransferItem } from './executor';

export interface Collected {
  items: TransferItem[];
  /** Arquivos fora de qualquer Mapeamento. */
  unmapped: number;
  warnings: string[];
  /** Arquivos e pastas que não puderam ser lidos. */
  errors: { item: TransferItem; message: string }[];
}

/**
 * Lista os arquivos locais a enviar. `selected` são caminhos relativos à raiz do
 * projeto, com "/" ('' é o projeto inteiro).
 */
export async function collectForUpload(
  projectRoot: string,
  selected: string[],
  server: Server,
  exclude: string[],
): Promise<Collected> {
  const isExcluded = exclusionFilter(exclude);
  const items = new Map<string, TransferItem>();
  const warnings: string[] = [];
  let unmapped = 0;
  const errors: Collected['errors'] = [];
  const fail = (path: string, message: string) =>
    errors.push({ item: { localPath: path, sourcePath: join(projectRoot, path), destinationPath: '' }, message });

  async function visit(path: string, ancestors: Set<string>, kind: string | undefined): Promise<void> {
    if (path !== '' && isExcluded(path)) return;
    const absolute = join(projectRoot, path);

    if (kind === 'file') {
      const destinationPath = toRemotePath(server, path);
      if (destinationPath) items.set(path, { localPath: path, sourcePath: absolute, destinationPath });
      else unmapped++;
      return;
    }
    if (kind !== 'directory') {
      warnings.push(`Ignorado (link quebrado ou arquivo especial): ${path}`);
      return;
    }
    // Não desce em pastas que não levam a nenhum Mapeamento.
    if (!toRemotePath(server, path) && !coversMapping(server, path)) return;

    // Só os ancestrais: a mesma pasta alcançada por dois links deve ir pelos dois.
    const real = await localSide.realpath(absolute);
    if (ancestors.has(real)) {
      warnings.push(`Ignorado (laço de links simbólicos): ${path}`);
      return;
    }
    const inner = new Set(ancestors).add(real);
    for (const { name, entry, error } of (await localSide.list(absolute)) ?? []) {
      const child = path ? `${path}/${name}` : name;
      if (error) {
        if (!isExcluded(child)) fail(child, error);
      } else await safeVisit(child, inner, entry?.kind);
    }
  }

  /** Uma pasta ilegível não pode impedir o envio do resto. */
  async function safeVisit(path: string, ancestors: Set<string>, kind: string | undefined): Promise<void> {
    try {
      await visit(path, ancestors, kind);
    } catch (error) {
      fail(path, (error as Error).message);
    }
  }

  for (const path of selected) {
    try {
      await safeVisit(path, new Set(), (await localSide.stat(join(projectRoot, path)))?.kind);
    } catch (error) {
      fail(path, (error as Error).message);
    }
  }
  return { items: [...items.values()], unmapped, warnings, errors };
}
