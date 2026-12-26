import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { ConnectionConfig } from '../config/types';
import { t } from '../l10n';

const run = promisify(execFile);
const MAX_JUMPS = 8;

/** Por onde passar para chegar ao host. */
export type Proxy =
  /** Saltos do ProxyJump, na ordem em que são conectados. */
  | { kind: 'jump'; hops: ResolvedConnection[] }
  /** ProxyCommand, já com os marcadores expandidos. */
  | { kind: 'command'; command: string };

export interface ResolvedConnection {
  host: string;
  port: number;
  username: string;
  identityFiles: string[];
  /** true quando a chave foi indicada na configuração e precisa existir. */
  identityRequired: boolean;
  agent?: string;
  knownHostsFiles: string[];
  hostKeyAlias?: string;
  proxy?: Proxy;
}

export interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  /** Substitui o ~/.ssh/config (usado nos testes). */
  sshConfigFile?: string;
}

interface Destination {
  host: string;
  user?: string;
  port?: number;
}

export async function resolveConnection(
  connection: ConnectionConfig,
  options: ResolveOptions = {},
): Promise<ResolvedConnection> {
  const env = options.env ?? process.env;

  if (connection.kind === 'inline') {
    const key = connection.privateKey && expandHome(connection.privateKey);
    if (key && !isAbsolute(key)) throw new Error(t('"privateKey" must be an absolute path or start with "~/".'));
    return {
      host: connection.host,
      port: connection.port,
      username: connection.username,
      identityFiles: key ? [key] : ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => join(homedir(), '.ssh', n)),
      identityRequired: Boolean(key),
      agent: env.SSH_AUTH_SOCK || undefined,
      knownHostsFiles: [join(homedir(), '.ssh', 'known_hosts'), '/etc/ssh/ssh_known_hosts'],
    };
  }

  return resolveAlias({ host: connection.alias }, options, { followProxy: true, depth: 0 });
}

/** O próprio OpenSSH resolve o alias, respeitando Include, Match e curingas. */
async function resolveAlias(
  destination: Destination,
  options: ResolveOptions,
  { followProxy, depth }: { followProxy: boolean; depth: number },
): Promise<ResolvedConnection> {
  const env = options.env ?? process.env;
  const args = [
    ...(options.sshConfigFile ? ['-F', options.sshConfigFile] : []),
    '-G',
    ...(destination.user ? ['-l', destination.user] : []),
    ...(destination.port ? ['-p', String(destination.port)] : []),
    '--',
    destination.host,
  ];
  let stdout: string;
  try {
    ({ stdout } = await run('ssh', args, { env }));
  } catch (error) {
    const { code, stderr } = error as { code?: unknown; stderr?: string };
    if (code === 'ENOENT') throw new Error(t('The ssh command was not found; install the OpenSSH client.'));
    throw new Error(t('Invalid SSH configuration: {0}', stderr?.trim() || (error as Error).message));
  }
  const values = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const key = line.slice(0, space).toLowerCase();
    values.set(key, [...(values.get(key) ?? []), line.slice(space + 1).trim()]);
  }
  const first = (key: string) => values.get(key)?.[0];
  const set = (key: string) => (first(key) && first(key) !== 'none' ? first(key) : undefined);

  const identityAgent = first('identityagent');
  let agent = env.SSH_AUTH_SOCK || undefined;
  if (identityAgent === 'none') agent = undefined;
  else if (identityAgent?.startsWith('$')) agent = env[identityAgent.replace(/[${}]/g, '')];
  else if (identityAgent && identityAgent !== 'SSH_AUTH_SOCK') agent = expandHome(identityAgent);

  const resolved: ResolvedConnection = {
    host: first('hostname') ?? destination.host,
    port: Number(first('port') ?? 22),
    username: first('user') ?? '',
    identityFiles: (values.get('identityfile') ?? []).map(expandHome),
    identityRequired: false,
    agent,
    knownHostsFiles: ['userknownhostsfile', 'globalknownhostsfile']
      .flatMap((key) => first(key)?.split(' ') ?? [])
      .map(expandHome),
    hostKeyAlias: first('hostkeyalias'),
  };
  if (!followProxy) return resolved;

  const jump = set('proxyjump');
  const command = set('proxycommand');
  if (jump) {
    const hops: ResolvedConnection[] = [];
    for (const [index, spec] of jump.split(',').entries()) {
      if (depth + index >= MAX_JUMPS) throw new Error(t('The ProxyJump chain is too long or loops back on itself.'));
      // Só o primeiro salto usa o proxy dele: os demais são alcançados pelo anterior.
      hops.push(await resolveAlias(parseHop(spec), options, { followProxy: index === 0, depth: depth + 1 }));
    }
    resolved.proxy = { kind: 'jump', hops };
  } else if (command) {
    if (first('proxyusefdpass') === 'yes') throw new Error(t('ProxyUseFdpass is not supported.'));
    resolved.proxy = {
      kind: 'command',
      command: expandTokens(command, {
        h: resolved.host,
        n: destination.host,
        p: String(resolved.port),
        r: resolved.username,
      }),
    };
  }
  return resolved;
}

/** Um salto: [user@]host[:port], ssh://… ou [IPv6]:port. */
export function parseHop(spec: string): Destination {
  const uri = spec.trim().replace(/^ssh:\/\//, '').replace(/\/$/, '');
  const at = uri.lastIndexOf('@');
  const user = at < 0 ? undefined : uri.slice(0, at);
  const address = uri.slice(at + 1);
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(address);
  // Um IPv6 sem colchetes tem mais de um ":" e não leva porta.
  const plain = /^([^:]+)(?::(\d+))?$/.exec(address);
  const [host, port] = bracket ? bracket.slice(1) : plain ? plain.slice(1) : [address];
  if (!host || host.startsWith('-')) throw new Error(t('Invalid ProxyJump host: {0}', spec));
  return { host, user, port: port ? Number(port) : undefined };
}

/** Os marcadores do ProxyCommand. O resultado vai para o shell, então os valores são conferidos. */
export function expandTokens(command: string, tokens: Record<string, string>): string {
  return command.replace(/%(.?)/g, (match, token: string) => {
    if (token === '%') return '%';
    const value = tokens[token];
    if (value === undefined) throw new Error(t('Unsupported token in ProxyCommand: {0}', match));
    if (!/^[A-Za-z0-9_.@:%-]*$/.test(value) || value.startsWith('-')) {
      throw new Error(t('Unsafe value for {0} in ProxyCommand: {1}', match, value));
    }
    return value;
  });
}

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}
