// Requer Docker: sobe um servidor SSH descartável, com chaves geradas para o teste.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type ConnectDependencies } from '../../src/ssh/connect';
import { resolveConnection, type ResolvedConnection } from '../../src/ssh/resolveConnection';
import { uploadFile } from '../../src/transfer/uploadFile';

const name = `remote-sync-test-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), 'remote-sync-'));
const plainKey = join(dir, 'plain');
const lockedKey = join(dir, 'locked');
const strangerKey = join(dir, 'stranger');
const knownHosts = join(dir, 'known_hosts');
let port = 0;
let agent: ChildProcess | undefined;

const sh = (command: string, args: string[], env?: NodeJS.ProcessEnv) =>
  execFileSync(command, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const remote = (script: string) => sh('docker', ['exec', '-u', 'deploy', name, 'sh', '-c', script]);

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

async function upload(local: string, path: string, overwrite = false) {
  const client = await connect(target(), deps());
  let conflicts = 0;
  try {
    const result = await uploadFile(client, {
      localPath: local, remotePath: path,
      confirmOverwrite: async () => (conflicts++, overwrite),
    });
    return { ...result, conflicts };
  } finally {
    client.end();
  }
}

beforeAll(async () => {
  for (const [file, pass] of [[plainKey, ''], [lockedKey, 'segredo'], [strangerKey, '']]) {
    sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', pass, '-f', file]);
  }
  sh('docker', ['build', '-q', '-t', 'remote-sync-test', import.meta.dirname]);
  sh('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::22', 'remote-sync-test']);
  port = Number(sh('docker', ['port', name, '22']).split(':').pop());
  const keys = readFileSync(`${plainKey}.pub`, 'utf8') + readFileSync(`${lockedKey}.pub`, 'utf8');
  remote(`mkdir -p ~/.ssh && printf '%s' '${keys}' > ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys`);
  for (let i = 0; ; i++) {
    try { sh('ssh-keyscan', ['-p', String(port), '127.0.0.1']).length || sh('false', []); break; }
    catch (error) { if (i > 50) throw error; await new Promise((r) => setTimeout(r, 200)); }
  }
}, 180_000);

afterAll(() => {
  agent?.kill();
  try { sh('docker', ['rm', '-f', name]); } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe('chave do host', () => {
  it('recusa host desconhecido não confirmado, sem gravar nada', async () => {
    await expect(connect(target(), deps('', false))).rejects.toThrow(/não foi confirmada/);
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
    await expect(connect(target({ knownHostsFiles: [forged] }), deps())).rejects.toThrow(/mudou/);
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
    await expect(connect(target({ identityFiles: [lockedKey] }), deps('errada'))).rejects.toThrow(/Passphrase incorreta/);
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
    await expect(connect(target({ identityFiles: [strangerKey] }), deps())).rejects.toThrow(/Falha na autenticação/);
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

describe('uploadFile', () => {
  const local = () => join(dir, 'a b.txt');
  const path = '/var/www/novo/sub/a b.txt';

  it('cria as pastas, preserva a data e segue a umask do servidor', async () => {
    writeFileSync(local(), 'um');
    utimesSync(local(), 1_700_000_000, 1_700_000_000);
    expect(await upload(local(), path)).toMatchObject({ status: 'uploaded', mtimePreserved: true });
    expect(remote(`cat '${path}'; echo; stat -c '%Y %a' '${path}'`)).toBe('um\n1700000000 644');
  });

  it('ignora arquivo igual', async () => {
    expect((await upload(local(), path)).status).toBe('identical');
  });

  it('mantém as permissões ao sobrescrever', async () => {
    remote(`chmod 755 '${path}'`);
    writeFileSync(local(), 'dois, maior');
    expect((await upload(local(), path)).status).toBe('uploaded');
    expect(remote(`cat '${path}'; echo; stat -c %a '${path}'`)).toBe('dois, maior\n755');
  });

  it('não sobrescreve destino mais novo sem confirmação', async () => {
    remote(`printf remoto > '${path}'`);
    utimesSync(local(), 1_700_000_100, 1_700_000_100);
    expect(await upload(local(), path)).toMatchObject({ status: 'cancelled', conflicts: 1 });
    expect(remote(`cat '${path}'`)).toBe('remoto');
    expect(await upload(local(), path, true)).toMatchObject({ status: 'uploaded', conflicts: 1 });
    expect(remote(`cat '${path}'`)).toBe('dois, maior');
  });

  it('envia arquivo vazio', async () => {
    const empty = join(dir, 'vazio');
    writeFileSync(empty, '');
    expect((await upload(empty, '/var/www/vazio')).status).toBe('uploaded');
    expect(remote('stat -c %s /var/www/vazio')).toBe('0');
  });

  it('recusa destino que é pasta', async () => {
    await expect(upload(local(), '/var/www/novo')).rejects.toThrow(/é uma pasta/);
  });
});
