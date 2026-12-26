import { readFile } from 'node:fs/promises';
import { Client, utils, type ConnectConfig, type ServerHostKeyAlgorithm } from 'ssh2';
import {
  addKnownKey, checkHostKey, fingerprint, hostKeyAlgorithms, hostSpec, keyType, lookupKnownKeys,
  type HostKeyStatus,
} from './knownHosts';
import type { ResolvedConnection } from './resolveConnection';
import { direct, throughCommand, throughJump, type Transport } from './transport';
import { t } from '../l10n';

export interface ConnectDependencies {
  /** Passphrases guardadas, por caminho de chave. */
  secrets: {
    get(keyPath: string): PromiseLike<string | undefined>;
    store(keyPath: string, passphrase: string): PromiseLike<void>;
    delete(keyPath: string): PromiseLike<void>;
  };
  askPassphrase(keyPath: string): PromiseLike<string | undefined>;
  confirmHost(host: string, type: string, fingerprint: string): PromiseLike<boolean>;
  /** Registra o que aconteceu. Nunca recebe segredos nem o texto do ProxyCommand. */
  log?(message: string): void;
}

class AuthenticationError extends Error {}

export async function connect(target: ResolvedConnection, deps: ConnectDependencies): Promise<Client> {
  const name = `${target.username}@${target.host}:${target.port}`;
  const transport = await openTransport(target, deps);
  try {
    deps.log?.(t('Connecting to {0}', name));
    const client = await authenticate(target, deps, transport);
    client.once('close', () => {
      deps.log?.(t('Disconnected from {0}', name));
      transport.close();
    });
    return client;
  } catch (error) {
    transport.close();
    throw error;
  }
}

/** Conecta os saltos, um através do outro, e devolve o caminho até o destino. */
async function openTransport(target: ResolvedConnection, deps: ConnectDependencies): Promise<Transport> {
  const { proxy } = target;
  if (!proxy) return direct;
  if (proxy.kind === 'command') {
    deps.log?.(t('Using ProxyCommand to reach {0}', target.host));
    return throughCommand(proxy.command);
  }

  const clients: Client[] = [];
  let first: Transport | undefined;
  const close = () => {
    [...clients].reverse().forEach((client) => client.end());
    first?.close();
  };
  try {
    for (const hop of proxy.hops) {
      const previous = clients.at(-1);
      const transport = previous ? throughJump(previous, hop, () => {}) : (first = await openTransport(hop, deps));
      deps.log?.(t('Connecting to jump host {0}', `${hop.username}@${hop.host}:${hop.port}`));
      try {
        clients.push(await authenticate(hop, deps, transport));
      } catch (error) {
        throw new Error(t('Jump host {0}: {1}', hop.host, (error as Error).message), { cause: error });
      }
    }
  } catch (error) {
    close();
    throw error;
  }
  return throughJump(clients.at(-1)!, target, close);
}

async function authenticate(target: ResolvedConnection, deps: ConnectDependencies, transport: Transport): Promise<Client> {
  if (target.agent) {
    try {
      const client = await attempt(target, deps, transport, { agent: target.agent });
      deps.log?.(t('Authenticated with {0}', 'ssh-agent'));
      return client;
    } catch (error) {
      if (!(error instanceof AuthenticationError)) throw error;
    }
  }

  for (const path of target.identityFiles) {
    let privateKey: Buffer;
    try {
      privateKey = await readFile(path);
    } catch (error) {
      if (target.identityRequired) throw new Error(t('Could not read the key {0}.', path), { cause: error });
      continue;
    }
    const unlocked = await unlock(path, privateKey, deps);
    if (!unlocked) continue;
    try {
      const client = await attempt(target, deps, transport, { privateKey, passphrase: unlocked.passphrase });
      deps.log?.(t('Authenticated with {0}', path));
      return client;
    } catch (error) {
      if (!(error instanceof AuthenticationError)) throw error;
    }
  }

  throw new Error(
    t('Authentication failed for {0}@{1}. Neither ssh-agent nor the private keys were accepted.', target.username, target.host),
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
  throw new Error(t('Wrong passphrase for the key {0}.', path));
}

/** Uma tentativa de conexão, confirmando antes a chave de um host desconhecido. */
async function attempt(
  target: ResolvedConnection,
  deps: ConnectDependencies,
  transport: Transport,
  auth: Pick<ConnectConfig, 'agent' | 'privateKey' | 'passphrase'>,
): Promise<Client> {
  const spec = hostSpec(target.host, target.port, target.hostKeyAlias);
  const known = await lookupKnownKeys(target.knownHostsFiles, spec);
  let presented: Buffer | undefined;
  let status: HostKeyStatus | undefined;

  const { sock, explain } = await transport.open();
  const client = new Client();
  try {
    await new Promise<void>((resolve, reject) => {
      client.on('ready', () => resolve());
      // O ouvinte fica para sempre: um erro sem ouvinte derrubaria o processo.
      client.on('error', reject);
      client.on('close', () => reject(new Error(t('The server closed the connection.'))));
      client.connect({
        host: target.host,
        port: target.port,
        sock,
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
    sock?.destroy();
    if (presented && status === 'unknown') {
      // A pergunta acontece fora do handshake para não estourar o tempo limite.
      if (!(await deps.confirmHost(spec, keyType(presented), fingerprint(presented)))) {
        throw new Error(t('Connection cancelled: the host key of {0} was not confirmed.', spec));
      }
      if (!target.knownHostsFiles[0]) throw new Error(t('No known_hosts file is configured.'));
      await addKnownKey(target.knownHostsFiles[0], spec, presented);
      return attempt(target, deps, transport, auth);
    }
    if (presented && (status === 'changed' || status === 'revoked')) {
      const problem =
        status === 'revoked'
          ? t('The host key of {0} was revoked (received: {1}).', spec, fingerprint(presented))
          : t('The host key of {0} has changed (received: {1}).', spec, fingerprint(presented));
      throw new Error(`${problem} ${t('Connection refused. If the change is legitimate, remove the old entry with "ssh-keygen -R".')}`);
    }
    const { level, code } = error as { level?: string; code?: string };
    if (level === 'client-authentication' || level === 'agent') {
      throw new AuthenticationError((error as Error).message);
    }
    const failure = describe(error as Error & { code?: string; level?: string }, target);
    const proxyFailure = await explain?.();
    if (proxyFailure) throw new Error(`${failure.message} ${proxyFailure}`, { cause: error });
    throw failure;
  }
}

/** As falhas de rede mais comuns, em palavras. */
function describe(error: Error & { code?: string; level?: string }, { host, port }: ResolvedConnection): Error {
  const message =
    error.code === 'ENOTFOUND'
      ? t('Host "{0}" not found. If it is an alias, check that it exists in ~/.ssh/config on this machine (on WSL, the Linux one, not the Windows one).', host)
      : error.code === 'ECONNREFUSED'
        ? t('Connection refused by {0}:{1}.', host, port)
        : error.code === 'ETIMEDOUT' || error.level === 'client-timeout'
          ? t('Timed out connecting to {0}:{1}.', host, port)
          : error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH'
            ? t('{0}:{1} is unreachable.', host, port)
            : undefined;
  return message ? new Error(message, { cause: error }) : error;
}
