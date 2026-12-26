import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import type { Client } from 'ssh2';
import { t } from '../l10n';
import type { ResolvedConnection } from './resolveConnection';

/** Como chegar a um host. Cada tentativa de autenticação precisa de um canal novo. */
export interface Transport {
  /** Sem `sock`, a conexão é TCP direta. */
  open(): Promise<{ sock?: Duplex; explain?(): Promise<string | undefined> }>;
  close(): void;
}

/** O mesmo prazo do handshake: o bastion esperaria o TCP dele, o que leva minutos. */
const FORWARD_TIMEOUT = 20_000;

export const direct: Transport = { open: async () => ({}), close: () => {} };

/** Um canal aberto pelo último salto até o host. */
export function throughJump(jump: Client, target: ResolvedConnection, close: () => void): Transport {
  return {
    close,
    open: () =>
      new Promise((resolve, reject) => {
        const fail = (error: Error) =>
          reject(new Error(t('The jump host could not reach {0}:{1}: {2}', target.host, target.port, error.message)));
        let late = false;
        const timer = setTimeout(() => {
          late = true;
          reject(new Error(t('Timed out connecting to {0}:{1}.', target.host, target.port)));
        }, FORWARD_TIMEOUT);
        try {
          jump.forwardOut('127.0.0.1', 0, target.host, target.port, (error, sock) => {
            clearTimeout(timer);
            if (error) fail(error);
            else if (late) sock.destroy();
            else resolve({ sock });
          });
        } catch (error) {
          clearTimeout(timer);
          fail(error as Error);
        }
      }),
  };
}

/** A entrada e a saída do ProxyCommand fazem o papel da conexão. */
export function throughCommand(command: string): Transport {
  const running = new Set<() => void>();
  return {
    close: () => running.forEach((kill) => kill()),
    async open() {
      const windows = process.platform === 'win32';
      const child = spawn(windows ? command : `exec ${command}`, {
        shell: windows ? true : process.env.SHELL || '/bin/sh',
        stdio: 'pipe',
      });
      let stderr = '';
      child.stderr.on('data', (data: Buffer) => (stderr = (stderr + data.toString()).slice(-2000)));
      const sock = Duplex.from({ readable: child.stdout, writable: child.stdin });
      const exited = new Promise<number | null>((resolve) => {
        child.on('exit', resolve);
        child.on('error', (error) => {
          stderr += error.message;
          sock.destroy();
          resolve(null);
        });
      });
      // Sem ouvintes, um erro de escrita num processo que já saiu derrubaria a extensão.
      child.stdin.on('error', () => {});
      sock.on('error', () => {});
      const kill = () => {
        running.delete(kill);
        sock.destroy();
        child.kill();
      };
      running.add(kill);
      return {
        sock,
        async explain() {
          const code = await Promise.race([
            exited,
            new Promise<undefined>((resolve) => setTimeout(resolve, 1000, undefined)),
          ]);
          // Sem saída de erro e sem código, o processo pode ter saído porque nós o encerramos.
          const details = [code ? t('exit code {0}', code) : '', stderr.trim()].filter(Boolean).join(': ');
          return details ? `ProxyCommand: ${details}` : undefined;
        },
      };
    },
  };
}
