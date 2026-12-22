export interface FileState {
  size: number;
  /** Em segundos inteiros: o SFTP não tem resolução menor que isso. */
  mtime: number;
}

/** O estado dos dois lados na última transferência, visto no sentido da transferência atual. */
export interface TransferRecord {
  source: FileState;
  destination: FileState;
}

export type Decision = 'identical' | 'transfer' | 'conflict';

export function sameState(a: FileState, b: FileState): boolean {
  return a.size === b.size && a.mtime === b.mtime;
}

export function classify(source: FileState, destination: FileState | undefined, record?: TransferRecord): Decision {
  // Sem arquivo no destino não há o que perder, mesmo havendo Registro.
  if (!destination) return 'transfer';
  if (sameState(source, destination)) return 'identical';
  if (!record) return destination.mtime > source.mtime ? 'conflict' : 'transfer';
  if (!sameState(destination, record.destination)) return 'conflict';
  return sameState(source, record.source) ? 'identical' : 'transfer';
}
