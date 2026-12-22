export interface FileState {
  size: number;
  /** Em segundos inteiros: o SFTP não tem resolução menor que isso. */
  mtime: number;
}

export type Decision = 'identical' | 'transfer' | 'conflict';

/** Regra usada quando não há Registro de transferência para o arquivo. */
export function classifyWithoutRecord(source: FileState, destination: FileState | undefined): Decision {
  if (!destination) return 'transfer';
  if (destination.size === source.size && destination.mtime === source.mtime) return 'identical';
  return destination.mtime > source.mtime ? 'conflict' : 'transfer';
}
