import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FileState } from './planner';

export interface RecordedState {
  local: FileState;
  remote: FileState;
}

interface Saved extends RecordedState {
  /** Usuário, host, porta e caminho remoto: se mudarem, o Registro não vale mais. */
  target: string;
}

const FLUSH_EVERY = 100;

/** Registro de transferência de um projeto, gravado em um arquivo desta máquina. */
export class Registro {
  private pending = 0;
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly file: string,
    private readonly entries: Map<string, Saved>,
  ) {}

  static async load(file: string, onCorrupt?: (backup: string) => void): Promise<Registro> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return new Registro(file, new Map());
    }
    try {
      return new Registro(file, new Map(Object.entries(JSON.parse(text) as Record<string, Saved>)));
    } catch {
      const backup = `${file}.corrompido`;
      await rename(file, backup);
      onCorrupt?.(backup);
      return new Registro(file, new Map());
    }
  }

  get(server: string, localPath: string, target: string): RecordedState | undefined {
    const saved = this.entries.get(JSON.stringify([server, localPath]));
    return saved?.target === target ? saved : undefined;
  }

  set(server: string, localPath: string, target: string, { local, remote }: RecordedState): void {
    this.entries.set(JSON.stringify([server, localPath]), { target, local, remote });
    if (++this.pending >= FLUSH_EVERY) void this.save().catch(() => (this.pending = FLUSH_EVERY));
  }

  /** Grava por arquivo temporário e renomeação, uma escrita de cada vez. */
  save(): Promise<void> {
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        if (!this.pending) return;
        this.pending = 0;
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(`${this.file}.tmp`, JSON.stringify(Object.fromEntries(this.entries)));
        await rename(`${this.file}.tmp`, this.file);
      });
    return this.writing;
  }
}
