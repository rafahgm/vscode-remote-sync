import { readFile } from 'node:fs/promises';
import { Client, utils, type ConnectConfig, type ServerHostKeyAlgorithm } from 'ssh2';
import {
  addKnownKey, checkHostKey, fingerprint, hostKeyAlgorithms, hostSpec, keyType, lookupKnownKeys,
  type HostKeyStatus,
} from './knownHosts';
import type { ResolvedConnection } from './resolveConnection';

export interface ConnectDependencies {
  /** Passphrases guardadas, por caminho de chave. */
  secrets: {
    get(keyPath: string): PromiseLike<string | undefined>;
    store(keyPath: string, passphrase: string): PromiseLike<void>;
    delete(keyPath: string): PromiseLike<void>;
  };
  askPassphrase(keyPath: string): PromiseLike<string | undefined>;
  confirmHost(host: string, type: string, fingerprint: string): PromiseLike<boolean>;
}

class AuthenticationError extends Error {}

export async function connect(target: ResolvedConnection, deps: ConnectDependencies): Promise<Client> {
  if (target.agent) {
    try {
      return await attempt(target, deps, { agent: target.agent });
    } catch (error) {
      if (!(error instanceof AuthenticationError)) throw error;
    }
  }

  for (const path of target.identityFiles) {
    let privateKey: Buffer;
    try {
      privateKey = await readFile(path);
    } catch (error) {
      if (target.identityRequired) throw new Error(`Não foi possível ler a chave ${path}.`, { cause: error });
      continue;
    }
    const unlocked = await unlock(path, privateKey, deps);
    if (!unlocked) continue;
    try {
      return await attempt(target, deps, { privateKey, passphrase: unlocked.passphrase });
    } catch (error) {
      if (!(error instanceof AuthenticationError)) throw error;
    }
  }

  throw new Error(
    `Falha na autenticação de ${target.username}@${target.host}. ` +
      'Nem o ssh-agent nem as chaves privadas foram aceitos.',
  );
}

/** Devolve undefined se a chave não puder ser usada (formato inválido ou pedido cancelado). */
async function unlock(
  path: string,
  key: Buffer,
  deps: ConnectDependencies,
): Promise<{ passphrase?: string } | undefined> {
  const parsed = utils.parseKey(key);
  if (!(parsed instanceof Error)) return {};
  if (!/no passphrase/i.test(parsed.message)) return undefined;

  const stored = await deps.secrets.get(path);
  if (stored !== undefined) {
    if (!(utils.parseKey(key, stored) instanceof Error)) return { passphrase: stored };
    await deps.secrets.delete(path);
  }
  for (let tries = 0; tries < 3; tries++) {
    const passphrase = await deps.askPassphrase(path);
    if (passphrase === undefined) return undefined;
    if (!(utils.parseKey(key, passphrase) instanceof Error)) {
      await deps.secrets.store(path, passphrase);
      return { passphrase };
    }
  }
  throw new Error(`Passphrase incorreta para a chave ${path}.`);
}

/** Uma tentativa de conexão, confirmando antes a chave de um host desconhecido. */
async function attempt(
  target: ResolvedConnection,
  deps: ConnectDependencies,
  auth: Pick<ConnectConfig, 'agent' | 'privateKey' | 'passphrase'>,
): Promise<Client> {
  const spec = hostSpec(target.host, target.port, target.hostKeyAlias);
  const known = await lookupKnownKeys(target.knownHostsFiles, spec);
  let presented: Buffer | undefined;
  let status: HostKeyStatus | undefined;

  const client = new Client();
  try {
    await new Promise<void>((resolve, reject) => {
      client.on('ready', () => resolve());
      // O ouvinte fica para sempre: um erro sem ouvinte derrubaria o processo.
      client.on('error', reject);
      client.on('close', () => reject(new Error('A conexão foi encerrada pelo servidor.')));
      client.connect({
        host: target.host,
        port: target.port,
        username: target.username,
        readyTimeout: 20_000,
        keepaliveInterval: 15_000,
        algorithms: { serverHostKey: hostKeyAlgorithms(known) as ServerHostKeyAlgorithm[] },
        hostVerifier: (key: Buffer) => {
          presented = key;
          status = checkHostKey(known, key);
          return status === 'trusted';
        },
        ...auth,
      });
    });
    return client;
  } catch (error) {
    client.end();
    if (presented && status === 'unknown') {
      // A pergunta acontece fora do handshake para não estourar o tempo limite.
      if (!(await deps.confirmHost(spec, keyType(presented), fingerprint(presented)))) {
        throw new Error(`Conexão cancelada: a chave do host ${spec} não foi confirmada.`);
      }
      if (!target.knownHostsFiles[0]) throw new Error('Nenhum arquivo known_hosts configurado.');
      await addKnownKey(target.knownHostsFiles[0], spec, presented);
      return attempt(target, deps, auth);
    }
    if (presented && (status === 'changed' || status === 'revoked')) {
      throw new Error(
        `A chave do host ${spec} ${status === 'revoked' ? 'foi revogada' : 'mudou'} ` +
          `(recebida: ${fingerprint(presented)}). Conexão recusada. ` +
          'Se a troca for legítima, remova a entrada antiga com "ssh-keygen -R".',
      );
    }
    const { level, code } = error as { level?: string; code?: string };
    if (level === 'client-authentication' || level === 'agent') {
      throw new AuthenticationError((error as Error).message);
    }
    if (code === 'ENOTFOUND') {
      throw new Error(
        `Host "${target.host}" não encontrado. Se for um alias, confira se ele existe no ~/.ssh/config ` +
          'desta máquina (no WSL, o do Linux, não o do Windows).',
      );
    }
    throw error;
  }
}
