import type { Client, SFTPWrapper } from 'ssh2';
import { connect, type ConnectDependencies } from './connect';
import type { ResolvedConnection } from './resolveConnection';
import { t } from '../l10n';

export interface Session {
  client: Client;
  sftp: SFTPWrapper;
  closed: boolean;
  /** Falha se a sessão fechar antes: o ssh2 nem sempre responde às operações pendentes. */
  guard<T>(operation: Promise<T>): Promise<T>;
}

/** Uma conexão SFTP por destino, aberta sob demanda e reaberta se cair. */
export class ConnectionPool {
  private readonly sessions = new Map<string, Promise<Session>>();

  constructor(private readonly dependencies: ConnectDependencies) {}

  get(target: ResolvedConnection): Promise<Session> {
    const key = JSON.stringify(target);
    let pending = this.sessions.get(key);
    if (!pending) {
      const evict = () => {
        if (this.sessions.get(key) === pending) this.sessions.delete(key);
      };
      pending = this.open(target, evict);
      this.sessions.set(key, pending);
      pending.catch(evict);
    }
    return pending;
  }

  private async open(target: ResolvedConnection, evict: () => void): Promise<Session> {
    const client = await connect(target, this.dependencies);
    try {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((error, value) => (error ? reject(error) : resolve(value)));
      });
      const waiting = new Set<(error: Error) => void>();
      const lost = () => new Error(t('The connection to the server was lost.'));
      const session: Session = {
        client,
        sftp,
        closed: false,
        guard: <T>(operation: Promise<T>) =>
          new Promise<T>((resolve, reject) => {
            if (session.closed) reject(lost());
            else waiting.add(reject);
            operation.then(resolve, reject).finally(() => waiting.delete(reject));
          }),
      };
      const close = () => {
        session.closed = true;
        waiting.forEach((reject) => reject(lost()));
        waiting.clear();
        evict();
        client.end();
      };
      client.on('close', close);
      sftp.on('close', close);
      return session;
    } catch (error) {
      client.end();
      throw error;
    }
  }

  dispose(): void {
    for (const pending of this.sessions.values()) pending.then((s) => s.client.end(), () => {});
    this.sessions.clear();
  }
}
