import { mkdir, readdir, realpath, stat, utimes } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { Attributes, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import type { FileState } from './planner';
import { t } from '../l10n';

export interface Entry extends FileState {
  kind: 'file' | 'directory' | 'other';
}

export interface Child {
  name: string;
  /** undefined quando é um link quebrado ou a consulta falhou. */
  entry?: Entry;
  error?: string;
}

/** Um dos lados de uma transferência. Links simbólicos são sempre seguidos. */
export interface Side {
  stat(path: string): Promise<Entry | undefined>;
  /** undefined se a pasta não existe. */
  list(path: string): Promise<Child[] | undefined>;
  /** A pasta que contém o caminho, com o separador deste lado. */
  parent(path: string): string;
  realpath(path: string): Promise<string>;
  makeDirectories(path: string): Promise<void>;
  setTime(path: string, mtime: number): Promise<void>;
}

export const localSide: Side = {
  parent: (path) => dirname(path),
  async stat(path) {
    try {
      const stats = await stat(path);
      return {
        kind: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other',
        size: stats.size,
        mtime: Math.floor(stats.mtimeMs / 1000),
      };
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw error;
    }
  },
  async list(path) {
    let names: string[];
    try {
      names = await readdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return Promise.all(
      names.sort().map(async (name): Promise<Child> => {
        try {
          return { name, entry: await localSide.stat(join(path, name)) };
        } catch (error) {
          return { name, error: (error as Error).message };
        }
      }),
    );
  },
  realpath: (path) => realpath(path),
  async makeDirectories(path) {
    await mkdir(path, { recursive: true });
  },
  setTime: (path, mtime) => utimes(path, mtime, mtime),
};

const NO_SUCH_FILE = 2;

/**
 * Um nome vindo do Servidor não pode sair da pasta onde será gravado. No Windows,
 * "\\" separa pastas e ":" indica unidade ou fluxo alternativo.
 */
export function isSafeName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  return !(platform === 'win32' ? /[/\0\\:]/ : /[/\0]/).test(name);
}

/** Lado remoto. Crie um por operação: as pastas criadas ficam memorizadas. */
export function remoteSide(sftp: SFTPWrapper): Side {
  const created = new Map<string, Promise<void>>();
  const entry = (stats: Stats | Attributes): Entry => {
    const type = stats.mode & 0o170000;
    return {
      kind: type === 0o100000 ? 'file' : type === 0o040000 ? 'directory' : 'other',
      size: stats.size,
      mtime: stats.mtime,
    };
  };

  async function statRemote(path: string): Promise<Entry | undefined> {
    try {
      return entry(await call<Stats>((done) => sftp.stat(path, done)));
    } catch (error) {
      if ((error as { code?: unknown }).code === NO_SUCH_FILE) return undefined;
      throw error;
    }
  }

  function makeDirectories(directory: string): Promise<void> {
    let pending = created.get(directory);
    if (!pending) {
      pending = (async () => {
        if (await statRemote(directory)) return;
        await makeDirectories(posix.dirname(directory));
        try {
          await call<void>((done) => sftp.mkdir(directory, (error) => done(error ?? undefined)));
        } catch (error) {
          // Outra transferência pode ter criado a pasta nesse meio-tempo.
          if ((await statRemote(directory))?.kind !== 'directory') throw error;
        }
      })();
      created.set(directory, pending);
    }
    return pending;
  }

  return {
    stat: statRemote,
    parent: (path) => posix.dirname(path),
    async list(path) {
      let items: FileEntryWithStats[];
      try {
        items = await call<FileEntryWithStats[]>((done) => sftp.readdir(path, done));
      } catch (error) {
        if ((error as { code?: unknown }).code === NO_SUCH_FILE) return undefined;
        throw error;
      }
      // Um nome com "/" vindo do servidor poderia escrever fora do projeto.
      const children = items.filter((i) => i.filename !== '.' && i.filename !== '..');
      return Promise.all(
        children.map(async ({ filename, attrs }): Promise<Child> => {
          if (!isSafeName(filename)) return { name: filename, error: t('Invalid file name received from the server.') };
          // O readdir descreve o próprio link; o alvo exige um stat.
          if ((attrs.mode & 0o170000) !== 0o120000) return { name: filename, entry: entry(attrs) };
          try {
            return { name: filename, entry: await statRemote(posix.join(path, filename)) };
          } catch (error) {
            return { name: filename, error: (error as Error).message };
          }
        }),
      );
    },
    realpath: (path) => call<string>((done) => sftp.realpath(path, done)),
    makeDirectories,
    setTime: (path, mtime) => call<void>((done) => sftp.utimes(path, mtime, mtime, (error) => done(error ?? undefined))),
  };
}

export function call<T>(run: (done: (error: Error | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, value) => (error ? reject(error) : resolve(value as T)));
  });
}
