import { posix } from 'node:path';
import type { Server } from '../config/types';

/**
 * Caminho absoluto no Servidor que corresponde a um caminho local
 * (relativo à raiz do projeto, com "/"). Sem Mapeamento, devolve undefined.
 */
export function toRemotePath(server: Server, localPath: string): string | undefined {
  if (localPath === '..' || localPath.startsWith('../') || localPath.startsWith('/')) return undefined;
  for (const { local, remote } of server.mappings) {
    if (local === '' || localPath === local || localPath.startsWith(`${local}/`)) {
      const rest = local === '' ? localPath : localPath.slice(local.length + 1);
      return posix.join(server.root, remote, rest);
    }
  }
  return undefined;
}

/** true se algum Mapeamento está dentro desta pasta local. */
export function coversMapping(server: Server, localDirectory: string): boolean {
  return server.mappings.some(({ local }) => localDirectory === '' || local.startsWith(`${localDirectory}/`));
}

/**
 * Os caminhos locais (relativos à raiz do projeto) que correspondem a um caminho do
 * Servidor. Há mais de um quando dois Mapeamentos alcançam a mesma pasta remota.
 */
export function toLocalPaths(server: Server, remotePath: string): string[] {
  const candidates = server.mappings.flatMap(({ local, remote }) => {
    const rest = posix.relative(posix.join(server.root, remote), remotePath);
    if (rest === '..' || rest.startsWith('../')) return [];
    const path = posix.join(local, rest);
    return [path === '.' ? '' : path];
  });
  return [...new Set(candidates)].filter((path) => toRemotePath(server, path) === remotePath);
}
