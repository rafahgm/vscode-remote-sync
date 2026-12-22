import { posix } from 'node:path';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import type { Config, ConnectionConfig, Mapping, Server } from './types';

export class ConfigError extends Error {}

const ALIAS = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;

export function parseConfig(text: string): Config {
  const errors: ParseError[] = [];
  const raw: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) {
    const { error, offset } = errors[0];
    const line = text.slice(0, offset).split('\n').length;
    throw new ConfigError(`JSON inválido na linha ${line} (${printParseErrorCode(error)}).`);
  }

  const root = object(raw, 'a configuração', ['$schema', 'exclude', 'servers']);
  if (!Array.isArray(root.servers) || root.servers.length === 0) {
    throw new ConfigError('"servers" deve ser uma lista com pelo menos um Servidor.');
  }
  const servers = root.servers.map(parseServer);

  const names = new Set<string>();
  for (const { name } of servers) {
    if (names.has(name)) throw new ConfigError(`Há mais de um Servidor chamado "${name}".`);
    names.add(name);
  }
  if (servers.filter((s) => s.isDefault).length > 1) {
    throw new ConfigError('Só pode haver um Servidor padrão ("default": true).');
  }

  return { exclude: stringList(root.exclude, '"exclude"'), servers };
}

/** O Servidor padrão; com um único Servidor configurado, ele mesmo. */
export function defaultServer(config: Config): Server {
  const found = config.servers.find((s) => s.isDefault);
  if (found) return found;
  if (config.servers.length === 1) return config.servers[0];
  throw new ConfigError('Nenhum Servidor padrão definido. Marque um com "default": true.');
}

function parseServer(raw: unknown, index: number): Server {
  const server = object(raw, `servers[${index}]`, [
    'name', 'default', 'sshHost', 'host', 'port', 'username', 'privateKey', 'root', 'mappings', 'exclude',
  ]);
  const name = text(server.name, `servers[${index}].name`);
  const where = `no Servidor "${name}"`;

  const root = text(server.root, `"root" ${where}`);
  if (!root.startsWith('/')) throw new ConfigError(`"root" ${where} deve ser um caminho absoluto.`);

  if (server.default !== undefined && typeof server.default !== 'boolean') {
    throw new ConfigError(`"default" ${where} deve ser true ou false.`);
  }

  if (!Array.isArray(server.mappings) || server.mappings.length === 0) {
    throw new ConfigError(`"mappings" ${where} deve ter pelo menos um Mapeamento.`);
  }
  const mappings = server.mappings.map((raw): Mapping => {
    const mapping = object(raw, `um Mapeamento ${where}`, ['local', 'remote']);
    return {
      local: relative(mapping.local, `"local" ${where}`),
      remote: relative(mapping.remote, `"remote" ${where}`),
    };
  });
  for (const [i, a] of mappings.entries()) {
    for (const b of mappings.slice(i + 1)) {
      if (contains(a.local, b.local) || contains(b.local, a.local)) {
        throw new ConfigError(`Mapeamentos locais sobrepostos ${where}: "${a.local || '.'}" e "${b.local || '.'}".`);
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
      throw new ConfigError(`Use "sshHost" ou os dados inline ${where}, não os dois (${inline.join(', ')}).`);
    }
    const alias = text(server.sshHost, `"sshHost" ${where}`);
    if (!ALIAS.test(alias)) throw new ConfigError(`"sshHost" ${where} tem caracteres inválidos.`);
    return { kind: 'alias', alias };
  }

  const port = server.port ?? 22;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`"port" ${where} deve ser um número entre 1 e 65535.`);
  }
  return {
    kind: 'inline',
    host: text(server.host, `"host" (ou "sshHost") ${where}`),
    port,
    username: text(server.username, `"username" ${where}`),
    privateKey: server.privateKey === undefined ? undefined : text(server.privateKey, `"privateKey" ${where}`),
  };
}

function object(value: unknown, what: string, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(`${what} deve ser um objeto.`);
  }
  const unknown = Object.keys(value).find((k) => !keys.includes(k));
  if (unknown) throw new ConfigError(`Campo desconhecido "${unknown}" em ${what}.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new ConfigError(`${what} é obrigatório.`);
  return value;
}

function stringList(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === '')) {
    throw new ConfigError(`${what} deve ser uma lista de padrões.`);
  }
  return value as string[];
}

/** Normaliza um caminho relativo, sem permitir que ele saia da raiz. */
function relative(value: unknown, what: string): string {
  const path = posix.normalize(text(value, what)).replace(/\/$/, '');
  if (path.startsWith('/') || path === '..' || path.startsWith('../')) {
    throw new ConfigError(`${what} deve ser um caminho relativo que não saia da raiz.`);
  }
  return path === '.' ? '' : path;
}

function contains(parent: string, child: string): boolean {
  return parent === '' || parent === child || child.startsWith(`${parent}/`);
}
