// Conexão: chave do host, autenticação e alias.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type ConnectDependencies } from '../../src/ssh/connect';
import { resolveConnection, type ResolvedConnection } from '../../src/ssh/resolveConnection';
import { sh, startSshServer, type SshServer } from './sshServer';

const dir = mkdtempSync(join(tmpdir(), 'remote-sync-'));
const plainKey = join(dir, 'plain');
const lockedKey = join(dir, 'locked');
const strangerKey = join(dir, 'stranger');
const knownHosts = join(dir, 'known_hosts');
let server: SshServer | undefined;
let port = 0;
let agent: ChildProcess | undefined;

const stored = new Map<string, string>();
const asked: string[] = [];
function deps(passphrase = 'segredo', trust = true): ConnectDependencies {
  return {
    secrets: {
      get: async (k) => stored.get(k),
      store: async (k, v) => void stored.set(k, v),
      delete: async (k) => void stored.delete(k),
    },
    askPassphrase: async (k) => (asked.push(k), passphrase),
    confirmHost: async () => trust,
  };
}

const target = (extra: Partial<ResolvedConnection> = {}): ResolvedConnection => ({
  host: '127.0.0.1', port, username: 'deploy', identityFiles: [plainKey], identityRequired: true,
  knownHostsFiles: [knownHosts], ...extra,
});

beforeAll(async () => {
  for (const [file, pass] of [[plainKey, ''], [lockedKey, 'segredo'], [strangerKey, '']]) {
    sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', pass, '-f', file]);
  }
  server = await startSshServer('conexao', [`${plainKey}.pub`, `${lockedKey}.pub`]);
  port = server.port;
}, 180_000);

afterAll(() => {
  agent?.kill();
  try { server?.remove(); } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe('chave do host', () => {
  it('recusa host desconhecido não confirmado, sem gravar nada', async () => {
    await expect(connect(target(), deps('', false))).rejects.toThrow(/was not confirmed/);
    expect(existsSync(knownHosts)).toBe(false);
  });

  it('grava o host confirmado e depois não pergunta mais', async () => {
    (await connect(target(), deps())).end();
    expect(readFileSync(knownHosts, 'utf8')).toContain(`[127.0.0.1]:${port} ssh-`);
    (await connect(target(), deps('', false))).end();
  });

  it('reconhece entradas com hash', async () => {
    sh('ssh-keygen', ['-H', '-f', knownHosts]);
    expect(readFileSync(knownHosts, 'utf8')).toMatch(/^\|1\|/);
    (await connect(target(), deps('', false))).end();
  });

  it('recusa chave de host diferente da conhecida', async () => {
    const forged = join(dir, 'forged_hosts');
    const other = readFileSync(`${strangerKey}.pub`, 'utf8').split(' ').slice(0, 2).join(' ');
    writeFileSync(forged, `[127.0.0.1]:${port} ${other}\n`);
    await expect(connect(target({ knownHostsFiles: [forged] }), deps())).rejects.toThrow(/has changed/);
  });
});

describe('autenticação', () => {
  it('pede a passphrase uma vez e reusa a guardada', async () => {
    const locked = target({ identityFiles: [lockedKey] });
    (await connect(locked, deps())).end();
    (await connect(locked, deps())).end();
    expect(asked).toEqual([lockedKey]);
  });

  it('descarta a passphrase guardada que não serve mais', async () => {
    stored.set(lockedKey, 'velha');
    (await connect(target({ identityFiles: [lockedKey] }), deps())).end();
    expect(stored.get(lockedKey)).toBe('segredo');
  });

  it('desiste depois de passphrases erradas', async () => {
    stored.clear();
    await expect(connect(target({ identityFiles: [lockedKey] }), deps('errada'))).rejects.toThrow(/Wrong passphrase/);
  });

  it('usa o ssh-agent sem pedir passphrase', async () => {
    const socket = join(dir, 'agent.sock');
    agent = spawn('ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' });
    for (let i = 0; !existsSync(socket) && i < 50; i++) await new Promise((r) => setTimeout(r, 100));
    sh('ssh-add', [plainKey], { ...process.env, SSH_AUTH_SOCK: socket });
    (await connect(target({ agent: socket, identityFiles: [] }), deps())).end();
  });

  it('cai para a chave quando o agent não responde', async () => {
    (await connect(target({ agent: join(dir, 'nao-existe.sock') }), deps())).end();
  });

  it('falha com mensagem clara quando nada é aceito', async () => {
    await expect(connect(target({ identityFiles: [strangerKey] }), deps())).rejects.toThrow(/Authentication failed/);
  });
});

describe('alias do ssh config', () => {
  it('resolve e conecta', async () => {
    const config = join(dir, 'config');
    writeFileSync(config, [
      'Host teste', '  HostName 127.0.0.1', `  Port ${port}`, '  User deploy',
      `  IdentityFile ${plainKey}`, `  UserKnownHostsFile ${knownHosts}`, '',
      'Host pulo', '  ProxyJump teste', '',
    ].join('\n'));
    const options = { sshConfigFile: config, env: { PATH: process.env.PATH } };
    const resolved = await resolveConnection({ kind: 'alias', alias: 'teste' }, options);
    expect(resolved).toMatchObject({ host: '127.0.0.1', port, username: 'deploy', identityFiles: [plainKey] });
    (await connect(resolved, deps('', false))).end();
    await expect(resolveConnection({ kind: 'alias', alias: 'pulo' }, options)).rejects.toThrow(/proxyjump/);
  });
});

