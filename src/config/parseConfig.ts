import { posix } from 'node:path';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import type { Config, ConnectionConfig, Mapping, Server } from './types';
import { t } from '../l10n';

export class ConfigError extends Error {}

const ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;

export function parseConfig(text: string): Config {
  const errors: ParseError[] = [];
  const raw: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) {
    const { error, offset } = errors[0];
    const line = text.slice(0, offset).split('\n').length;
    throw new ConfigError(t('Invalid JSON on line {0} ({1}).', line, printParseErrorCode(error)));
  }

  const root = object(raw, t('the configuration'), ['$schema', 'exclude', 'servers']);
  if (!Array.isArray(root.servers) || root.servers.length === 0) {
    throw new ConfigError(t('"servers" must be a list with at least one Server.'));
  }
  const servers = root.servers.map(parseServer);

  const names = new Set<string>();
  for (const { name } of servers) {
    if (names.has(name)) throw new ConfigError(t('There is more than one Server named "{0}".', name));
    names.add(name);
  }
  if (servers.filter((s) => s.isDefault).length > 1) {
    throw new ConfigError(t('There can be only one default Server ("default": true).'));
  }

  return { exclude: stringList(root.exclude, '"exclude"'), servers };
}

/**
 * O Servidor padrão: o que a pessoa escolheu, se ainda existir; senão o marcado na configuração;
 * com um único Servidor configurado, ele mesmo.
 */
export function findDefault(config: Config, chosen?: string): Server | undefined {
  return (
    config.servers.find((s) => s.name === chosen) ??
    config.servers.find((s) => s.isDefault) ??
    (config.servers.length === 1 ? config.servers[0] : undefined)
  );
}

export function defaultServer(config: Config, chosen?: string): Server {
  const found = findDefault(config, chosen);
  if (found) return found;
  throw new ConfigError(t('No default Server is defined. Choose one in the status bar or mark one with "default": true.'));
}

function parseServer(raw: unknown, index: number): Server {
  const server = object(raw, `servers[${index}]`, [
    'name', 'default', 'sshHost', 'host', 'port', 'username', 'privateKey', 'root', 'mappings', 'exclude',
  ]);
  const name = text(server.name, `servers[${index}].name`);
  const where = t('in Server "{0}"', name);

  const root = text(server.root, `"root" ${where}`);
  if (!root.startsWith('/')) throw new ConfigError(t('"root" {0} must be an absolute path.', where));

  if (server.default !== undefined && typeof server.default !== 'boolean') {
    throw new ConfigError(t('"default" {0} must be true or false.', where));
  }

  if (!Array.isArray(server.mappings) || server.mappings.length === 0) {
    throw new ConfigError(t('"mappings" {0} must have at least one Mapping.', where));
  }
  const mappings = server.mappings.map((raw): Mapping => {
    const mapping = object(raw, t('a Mapping {0}', where), ['local', 'remote']);
    return {
      local: relative(mapping.local, `"local" ${where}`),
      remote: relative(mapping.remote, `"remote" ${where}`),
    };
  });
  for (const [i, a] of mappings.entries()) {
    for (const b of mappings.slice(i + 1)) {
      if (contains(a.local, b.local) || contains(b.local, a.local)) {
        throw new ConfigError(t('Overlapping local Mappings {0}: "{1}" and "{2}".', where, a.local || '.', b.local || '.'));
      }
    }
  }

  return {
    name,
    isDefault: server.default === true,
    root: posix.normalize(root),
    connection: parseConnection(server, where),
    mappings,
    exclude: stringList(server.exclude, `"exclude" ${where}`),
  };
}

function parseConnection(server: Record<string, unknown>, where: string): ConnectionConfig {
  const inline = ['host', 'port', 'username', 'privateKey'].filter((k) => server[k] !== undefined);
  if (server.sshHost !== undefined) {
    if (inline.length) {
      throw new ConfigError(t('Use either "sshHost" or inline settings {0}, not both ({1}).', where, inline.join(', ')));
    }
    const alias = text(server.sshHost, `"sshHost" ${where}`);
    if (!ALIAS.test(alias)) throw new ConfigError(t('"sshHost" {0} has invalid characters.', where));
    return { kind: 'alias', alias };
  }

  const port = server.port ?? 22;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(t('"port" {0} must be a number between 1 and 65535.', where));
  }
  return {
    kind: 'inline',
    host: text(server.host, t('"host" (or "sshHost") {0}', where)),
    port,
    username: text(server.username, `"username" ${where}`),
    privateKey: server.privateKey === undefined ? undefined : text(server.privateKey, `"privateKey" ${where}`),
  };
}

function object(value: unknown, what: string, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(t('{0} must be an object.', what));
  }
  const unknown = Object.keys(value).find((k) => !keys.includes(k));
  if (unknown) throw new ConfigError(t('Unknown field "{0}" in {1}.', unknown, what));
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new ConfigError(t('{0} is required.', what));
  return value;
}

function stringList(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === '')) {
    throw new ConfigError(t('{0} must be a list of patterns.', what));
  }
  return value as string[];
}

/** Normaliza um caminho relativo, sem permitir que ele saia da raiz. */
function relative(value: unknown, what: string): string {
  const path = posix.normalize(text(value, what)).replace(/\/$/, '');
  if (path.startsWith('/') || path === '..' || path.startsWith('../')) {
    throw new ConfigError(t('{0} must be a relative path that stays inside the root.', what));
  }
  return path === '.' ? '' : path;
}

function contains(parent: string, child: string): boolean {
  return parent === '' || parent === child || child.startsWith(`${parent}/`);
}
