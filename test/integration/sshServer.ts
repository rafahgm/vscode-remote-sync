// Requer Docker: um servidor SSH descartável, com chaves geradas para o teste.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Ambiente original: os testes trocam o HOME, de que o cliente Docker depende.
const original = { ...process.env };

export const sh = (command: string, args: string[], env: NodeJS.ProcessEnv = original) =>
  execFileSync(command, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export interface SshServer {
  port: number;
  run(script: string, user?: string): string;
  remove(): void;
}

export async function startSshServer(label: string, publicKeys: string[]): Promise<SshServer> {
  const name = `remote-sync-test-${label}-${process.pid}`;
  sh('docker', ['build', '-q', '-t', 'remote-sync-test', import.meta.dirname]);
  sh('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::22', 'remote-sync-test']);
  const port = Number(sh('docker', ['port', name, '22']).split(':').pop());
  const run = (script: string, user = 'deploy') => sh('docker', ['exec', '-u', user, name, 'sh', '-c', script]);
  const keys = publicKeys.map((file) => readFileSync(file, 'utf8')).join('');
  run(`umask 077; mkdir -p ~/.ssh && printf '%s' '${keys}' > ~/.ssh/authorized_keys`);
  for (let i = 0; ; i++) {
    try {
      if (sh('ssh-keyscan', ['-p', String(port), '127.0.0.1'])) break;
      throw new Error('o sshd ainda não respondeu');
    } catch (error) {
      if (i > 50) throw error;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return { port, run, remove: () => void sh('docker', ['rm', '-f', name]) };
}
