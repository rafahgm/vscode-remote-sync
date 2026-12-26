// ProxyJump e ProxyCommand contra servidores reais. O destino não publica porta: só os
// intermediários o alcançam, pelo nome, numa rede do Docker.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type ConnectDependencies } from '../../src/ssh/connect';
import { ConnectionPool } from '../../src/ssh/connectionPool';
import { resolveConnection } from '../../src/ssh/resolveConnection';
import { sh } from './sshServer';

const dir = mkdtempSync(join(tmpdir(), 'remote-sync-proxy-'));
const key = join(dir, 'key');
const stranger = join(dir, 'stranger');
const knownHosts = join(dir, 'known_hosts');
const config = join(dir, 'config');
const net = `sfs-proxy-${process.pid}`;
const names = { bastion: `${net}-bastion`, second: `${net}-second`, target: `${net}-target` };
const confirmed: string[] = [];
const logged: string[] = [];
const deps: ConnectDependencies = {
  secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
  askPassphrase: async () => undefined,
  confirmHost: async (host) => (confirmed.push(host), true),
  log: (message) => logged.push(message),
};
const options = { sshConfigFile: config, env: { PATH: process.env.PATH } };
const resolve = (alias: string) => resolveConnection({ kind: 'alias', alias }, options);
const exec = (container: string, script: string, user = 'deploy') =>
  sh('docker', ['exec', '-u', user, container, 'sh', '-c', script]);
/** Sessões SSH de usuário abertas num contêiner. */
const sessions = (container: string) => Number(exec(container, "ps -o args | grep -c '^sshd[^ ]*: deploy .priv' || true"));
/** Repete até a condição valer; um runner lento não pode reprovar o release. */
async function eventually(check: () => void, limit = 10_000): Promise<void> {
  for (const start = Date.now(); ; ) {
    try {
      return check();
    } catch (error) {
      if (Date.now() - start > limit) throw error;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
const readHome = (client: Awaited<ReturnType<typeof connect>>) =>
  new Promise<string>((done, reject) =>
    client.sftp((error, sftp) =>
      error ? reject(error) : sftp.readFile('/etc/hostname', (e, data) => (e ? reject(e) : done(String(data).trim()))),
    ),
  );

beforeAll(async () => {
  sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', stranger]);
  sh('docker', ['build', '-q', '-t', 'remote-sync-test', import.meta.dirname]);
  sh('docker', ['network', 'create', net]);
  const publicKey = readFileSync(`${key}.pub`, 'utf8');
  for (const name of Object.values(names)) {
    const publish = name === names.bastion ? ['-p', '127.0.0.1::22'] : [];
    sh('docker', ['run', '-d', '--rm', '--name', name, '--hostname', name, '--network', net, ...publish, 'remote-sync-test']);
    exec(name, `umask 077; mkdir -p ~/.ssh && printf '%s' '${publicKey}' > ~/.ssh/authorized_keys`);
  }
  const port = Number(sh('docker', ['port', names.bastion, '22']).split(':').pop());
  for (const name of Object.values(names)) {
    await eventually(() => void exec(name, 'nc -z 127.0.0.1 22', 'root'));
  }
  await eventually(() => void sh('ssh-keyscan', ['-p', String(port), '127.0.0.1']).length);
  const host = (alias: string, ...lines: string[]) => [`Host ${alias}`, ...lines.map((l) => `  ${l}`)].join('\n');
  const proxyCommand = `docker exec -i ${names.bastion} nc %h %p`;
  writeFileSync(config, [
    host('bastion', 'HostName 127.0.0.1', `Port ${port}`),
    host('second', `HostName ${names.second}`),
    host('um', `HostName ${names.target}`, 'ProxyJump bastion'),
    host('dois', `HostName ${names.target}`, 'ProxyJump bastion,second'),
    host('aninhado', `HostName ${names.target}`, 'ProxyJump meio'),
    host('meio', `HostName ${names.second}`, 'ProxyJump bastion'),
    host('laco', `HostName ${names.target}`, 'ProxyJump laco'),
    host('comando', `HostName ${names.target}`, `ProxyCommand ${proxyCommand}`),
    host('quebrado', `HostName ${names.target}`, 'ProxyCommand sh -c "echo sem-rota >&2; exit 3"'),
    host('mudo', `HostName ${names.target}`, 'ProxyCommand sleep 60'),
    host('sem-saida', 'HostName 127.0.0.1', 'Port 1', 'ProxyJump bastion'),
    host('*', 'User deploy', `IdentityFile ${key}`, `UserKnownHostsFile ${knownHosts}`, 'GlobalKnownHostsFile /dev/null'),
  ].join('\n'));
}, 180_000);

afterAll(() => {
  try {
    sh('docker', ['rm', '-f', ...Object.values(names)]);
    sh('docker', ['network', 'rm', net]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProxyJump', () => {
  it('passa por um salto, confirmando as duas chaves, e fecha tudo ao terminar', async () => {
    const client = await connect(await resolve('um'), deps);
    expect(await readHome(client)).toBe(names.target);
    expect(confirmed).toHaveLength(2);
    expect(sessions(names.bastion)).toBe(1);
    client.end();
    await eventually(() => expect(sessions(names.bastion)).toBe(0));
    expect(logged.join('\n')).toContain('Connecting to jump host');
  });

  it.each(['dois', 'aninhado'])('passa por dois saltos (%s)', async (alias) => {
    const client = await connect(await resolve(alias), deps);
    expect(await readHome(client)).toBe(names.target);
    expect(sessions(names.bastion)).toBeGreaterThan(0);
    expect(sessions(names.second)).toBeGreaterThan(0);
    client.end();
    await eventually(() => expect(sessions(names.bastion) + sessions(names.second)).toBe(0));
  });

  it('usa a chave quando o agent não tem a certa', async () => {
    const socket = join(dir, 'agent.sock');
    const agent = sh('ssh-agent', ['-a', socket]);
    try {
      sh('ssh-add', [stranger], { ...process.env, SSH_AUTH_SOCK: socket });
      const target = await resolveConnection({ kind: 'alias', alias: 'um' }, { ...options, env: { PATH: process.env.PATH, SSH_AUTH_SOCK: socket } });
      (await connect(target, deps)).end();
    } finally {
      process.kill(Number(/SSH_AGENT_PID=(\d+)/.exec(agent)![1]));
    }
  });

  it('recusa um laço', async () => {
    await expect(resolve('laco')).rejects.toThrow(/loops back/);
  });

  it('diz quando o salto não alcança o destino, sem deixar a conexão aberta', async () => {
    await expect(connect(await resolve('sem-saida'), deps)).rejects.toThrow(/jump host could not reach/);
    await eventually(() => expect(sessions(names.bastion)).toBe(0));
  });

  it('não deixa nada aberto quando a chave do destino é recusada', async () => {
    const target = { ...(await resolve('um')), identityFiles: [stranger] };
    await expect(connect(target, deps)).rejects.toThrow(/Authentication failed/);
    await eventually(() => expect(sessions(names.bastion)).toBe(0));
  });

  it('recusa a chave trocada de um salto', async () => {
    const forged = join(dir, 'forged');
    const bastion = await resolve('bastion');
    writeFileSync(forged, `[127.0.0.1]:${bastion.port} ${readFileSync(`${stranger}.pub`, 'utf8')}`);
    const target = await resolve('um');
    if (target.proxy?.kind !== 'jump') throw new Error('sem salto');
    target.proxy.hops[0].knownHostsFiles = [forged];
    await expect(connect(target, deps)).rejects.toThrow(/Jump host 127.0.0.1: .*has changed/);
  });

  it('quando o salto cai, a sessão é encerrada e a próxima reconecta', async () => {
    const pool = new ConnectionPool(deps);
    const target = await resolve('um');
    const session = await pool.get(target);
    exec(names.bastion, "pkill -f '^sshd[^ ]*: deploy'", 'root');
    await eventually(() => expect(session.closed).toBe(true));
    const again = await pool.get(target);
    expect(again).not.toBe(session);
    pool.dispose();
    await eventually(() => expect(sessions(names.bastion)).toBe(0));
  });
});

describe('ProxyCommand', () => {
  const running = () => sh('sh', ['-c', `pgrep -fc 'docker exec -i ${names.bastion} [n]c' || true`]);

  it('conecta através do comando e o encerra junto', async () => {
    const client = await connect(await resolve('comando'), deps);
    expect(await readHome(client)).toBe(names.target);
    expect(Number(running())).toBeGreaterThan(0);
    client.end();
    await eventually(() => expect(running()).toBe('0'));
    expect(logged.join('\n')).not.toContain('docker exec');
  });

  it('um comando mudo que não conecta é um tempo esgotado', async () => {
    await expect(connect(await resolve('mudo'), deps)).rejects.toThrow(/Timed out connecting/);
  }, 40_000);

  it('mostra o código e o erro de um comando que falha', async () => {
    await expect(connect(await resolve('quebrado'), deps)).rejects.toThrow(/exit code 3.*sem-rota/);
  });
});
