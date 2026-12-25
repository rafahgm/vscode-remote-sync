import { posix } from 'node:path';
import type { Child, Entry, Side } from './fs';
import { classify, sameState, type FileState, type TransferRecord } from './planner';
import { t } from '../l10n';

export interface TransferItem {
  /** Relativo à raiz do projeto, com "/". */
  localPath: string;
  sourcePath: string;
  destinationPath: string;
  /** O lado do Servidor: a origem no Download, o destino no Upload. */
  remotePath: string;
}

export interface TransferEnvironment {
  source: Side;
  destination: Side;
  /**
   * `stillSame` diz se o destino continua como foi classificado. Quem copia em duas
   * fases deve consultá-lo logo antes de escrever e lançar DestinationChanged.
   */
  copy(sourcePath: string, destinationPath: string, stillSame: () => Promise<boolean>): Promise<void>;
  /** Permite listar pastas de destino uma vez só; não use quando o destino é local. */
  listDestination?: boolean;
  records: {
    get(item: TransferItem): TransferRecord | undefined;
    set(item: TransferItem, record: TransferRecord): void;
  };
}

export class DestinationChanged extends Error {}

export interface Conflict {
  item: TransferItem;
  source: FileState;
  destination: FileState;
}

export type Outcome =
  | { status: 'transferred'; timePreserved: boolean }
  | { status: 'identical' }
  | ({ status: 'conflict' } & Conflict);

/**
 * Transfere um arquivo, se for o caso. `accepted` é o estado do destino que a pessoa
 * aceitou sobrescrever: se ele mudou desde então, volta a ser Conflito.
 */
export async function transferFile(
  item: TransferItem,
  environment: TransferEnvironment,
  accepted?: FileState,
  lookup: (path: string) => Promise<Entry | undefined> = (path) => environment.destination.stat(path),
): Promise<Outcome> {
  const { source, destination, records } = environment;
  const from = await source.stat(item.sourcePath);
  if (from?.kind !== 'file') throw new Error(t('The source file no longer exists.'));
  const to = await lookup(item.destinationPath);
  if (to && to.kind !== 'file') throw new Error(t('The destination {0} is not a file.', item.destinationPath));

  const sourceState = state(from);
  const destinationState = to && state(to);
  const decision = classify(sourceState, destinationState, records.get(item));
  if (decision === 'identical') {
    // Registrar também os iguais permite detectar Conflitos neles depois.
    if (destinationState && sameState(sourceState, destinationState)) {
      records.set(item, { source: sourceState, destination: destinationState });
    }
    return { status: 'identical' };
  }
  if (decision === 'conflict' && !(accepted && sameState(accepted, destinationState!))) {
    return { status: 'conflict', item, source: sourceState, destination: destinationState! };
  }

  if (!to) await destination.makeDirectories(destination.parent(item.destinationPath));
  const stillSame = async () => {
    const now = await destination.stat(item.destinationPath);
    return destinationState ? now?.kind === 'file' && sameState(now, destinationState) : !now;
  };
  try {
    await environment.copy(item.sourcePath, item.destinationPath, stillSame);
  } catch (error) {
    if (!(error instanceof DestinationChanged)) throw error;
    const now = await destination.stat(item.destinationPath);
    if (now?.kind !== 'file') throw new Error(t('The destination {0} changed during the transfer.', item.destinationPath));
    return { status: 'conflict', item, source: sourceState, destination: state(now) };
  }
  let timePreserved = true;
  try {
    await destination.setTime(item.destinationPath, sourceState.mtime);
  } catch {
    timePreserved = false;
  }
  // Registra o que de fato ficou no destino, mesmo que a data não tenha sido aceita.
  const written = await destination.stat(item.destinationPath);
  if (written) records.set(item, { source: sourceState, destination: state(written) });
  return { status: 'transferred', timePreserved };
}

export interface Summary {
  transferred: TransferItem[];
  identical: TransferItem[];
  conflicts: Conflict[];
  errors: { item: TransferItem; message: string }[];
  timeNotPreserved: number;
  /** Arquivos não iniciados por cancelamento ou perda da conexão. */
  notStarted: number;
}

export interface BatchOptions {
  concurrency?: number;
  shouldStop?(): boolean;
  /** Envolve cada arquivo, para que uma conexão perdida não deixe o lote pendurado. */
  guard?<T>(operation: Promise<T>): Promise<T>;
  onDone?(done: number, total: number): void;
}

/** Transfere o que não tem Conflito; os Conflitos voltam para decisão. */
export async function transferAll(
  items: TransferItem[],
  environment: TransferEnvironment,
  options: BatchOptions = {},
): Promise<Summary> {
  const summary: Summary = {
    transferred: [], identical: [], conflicts: [], errors: [], timeNotPreserved: 0, notStarted: 0,
  };

  // Uma listagem por pasta de destino, em vez de um stat por arquivo.
  const listings = new Map<string, Promise<Map<string, Child> | undefined>>();
  async function lookup(path: string): Promise<Entry | undefined> {
    if (!environment.listDestination) return environment.destination.stat(path);
    const directory = posix.dirname(path);
    let listing = listings.get(directory);
    if (!listing) {
      listing = environment.destination.list(directory).then(
        (children) => new Map(children?.map((c) => [c.name, c])),
        // Pasta sem permissão de leitura: consulta um arquivo de cada vez.
        () => undefined,
      );
      listings.set(directory, listing);
    }
    const names = await listing;
    const child = names?.get(posix.basename(path));
    // Sem listagem, ou com erro no item, consulta direto: um erro não pode parecer "não existe".
    if (!names || child?.error) return environment.destination.stat(path);
    return child?.entry;
  }

  let next = 0;
  let done = 0;
  async function worker(): Promise<void> {
    while (next < items.length && !options.shouldStop?.()) {
      const item = items[next++];
      try {
        const transfer = transferFile(item, environment, undefined, lookup);
        const outcome = await (options.guard ? options.guard(transfer) : transfer);
        if (outcome.status === 'conflict') summary.conflicts.push(outcome);
        else summary[outcome.status].push(item);
        if (outcome.status === 'transferred' && !outcome.timePreserved) summary.timeNotPreserved++;
      } catch (error) {
        summary.errors.push({ item, message: error instanceof Error ? error.message : String(error) });
      }
      options.onDone?.(++done, items.length);
    }
  }
  await Promise.all(Array.from({ length: options.concurrency ?? 4 }, worker));
  summary.notStarted = items.length - next;
  return summary;
}

function state({ size, mtime }: Entry): FileState {
  return { size, mtime };
}
