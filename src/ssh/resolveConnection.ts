import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { ConnectionConfig } from '../config/types';
import { t } from '../l10n';

const run = promisify(execFile);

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
}

export interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  /** Substitui o ~/.ssh/config (usado nos testes). */
  sshConfigFile?: string;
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

  // O próprio OpenSSH resolve o alias, respeitando Include, Match e curingas.
  const configFile = options.sshConfigFile ? ['-F', options.sshConfigFile] : [];
  const { stdout } = await run('ssh', [...configFile, '-G', '--', connection.alias], { env });
  const values = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const key = line.slice(0, space).toLowerCase();
    values.set(key, [...(values.get(key) ?? []), line.slice(space + 1).trim()]);
  }
  const first = (key: string) => values.get(key)?.[0];

  for (const key of ['proxyjump', 'proxycommand']) {
    if (first(key) && first(key) !== 'none') {
      throw new Error(t('The alias "{0}" uses {1}, which is not supported yet.', connection.alias, key));
    }
  }

  const identityAgent = first('identityagent');
  let agent = env.SSH_AUTH_SOCK || undefined;
  if (identityAgent === 'none') agent = undefined;
  else if (identityAgent?.startsWith('$')) agent = env[identityAgent.replace(/[${}]/g, '')];
  else if (identityAgent && identityAgent !== 'SSH_AUTH_SOCK') agent = expandHome(identityAgent);

  const knownHosts = ['userknownhostsfile', 'globalknownhostsfile']
    .flatMap((key) => first(key)?.split(' ') ?? [])
    .map(expandHome);

  return {
    host: first('hostname') ?? connection.alias,
    port: Number(first('port') ?? 22),
    username: first('user') ?? '',
    identityFiles: (values.get('identityfile') ?? []).map(expandHome),
    identityRequired: false,
    agent,
    knownHostsFiles: knownHosts,
    hostKeyAlias: first('hostkeyalias'),
  };
}

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}
