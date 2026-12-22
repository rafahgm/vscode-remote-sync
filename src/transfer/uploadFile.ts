import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import type { Client, SFTPWrapper, Stats } from 'ssh2';
import { classifyWithoutRecord, type FileState } from './planner';

const NO_SUCH_FILE = 2;

export type UploadResult =
  | { status: 'uploaded'; mtimePreserved: boolean }
  | { status: 'identical' }
  | { status: 'cancelled' };

export interface UploadRequest {
  localPath: string;
  remotePath: string;
  /** Chamado em caso de Conflito; devolve true para sobrescrever. */
  confirmOverwrite(local: FileState, remote: FileState): Promise<boolean>;
}

export async function uploadFile(client: Client, request: UploadRequest): Promise<UploadResult> {
  const { localPath, remotePath } = request;
  const stats = await stat(localPath);
  const source: FileState = { size: stats.size, mtime: Math.floor(stats.mtimeMs / 1000) };

  const sftp = await call<SFTPWrapper>((done) => client.sftp(done));
  try {
    const existing = await remoteStat(sftp, remotePath);
    if (existing?.isDirectory()) throw new Error(`O destino ${remotePath} é uma pasta.`);
    const destination = existing && { size: existing.size, mtime: existing.mtime };

    const decision = classifyWithoutRecord(source, destination);
    if (decision === 'identical') return { status: 'identical' };
    if (decision === 'conflict' && !(await request.confirmOverwrite(source, destination!))) {
      return { status: 'cancelled' };
    }

    if (!existing) await makeDirectories(sftp, posix.dirname(remotePath));
    // Sem "mode": arquivo novo segue a umask do servidor e o existente mantém as permissões.
    await call<void>((done) => sftp.fastPut(localPath, remotePath, (error) => done(error ?? undefined)));

    try {
      await call<void>((done) =>
        sftp.utimes(remotePath, source.mtime, source.mtime, (error) => done(error ?? undefined)),
      );
    } catch {
      return { status: 'uploaded', mtimePreserved: false };
    }
    return { status: 'uploaded', mtimePreserved: true };
  } finally {
    sftp.end();
  }
}

async function remoteStat(sftp: SFTPWrapper, path: string): Promise<Stats | undefined> {
  try {
    return await call<Stats>((done) => sftp.stat(path, done));
  } catch (error) {
    if ((error as { code?: unknown }).code === NO_SUCH_FILE) return undefined;
    throw error;
  }
}

async function makeDirectories(sftp: SFTPWrapper, directory: string): Promise<void> {
  if (await remoteStat(sftp, directory)) return;
  await makeDirectories(sftp, posix.dirname(directory));
  try {
    await call<void>((done) => sftp.mkdir(directory, (error) => done(error ?? undefined)));
  } catch (error) {
    // Outra transferência pode ter criado a pasta nesse meio-tempo.
    if (!(await remoteStat(sftp, directory))?.isDirectory()) throw error;
  }
}

function call<T>(run: (done: (error: Error | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    run((error, value) => (error ? reject(error) : resolve(value as T)));
  });
}
