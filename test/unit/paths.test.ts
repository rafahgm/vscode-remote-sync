import { describe, expect, it } from 'vitest';
import type { Server } from '../../src/config/types';
import { exclusionFilter } from '../../src/paths/exclusions';
import { toLocalPaths, toRemotePath } from '../../src/paths/mapping';

const server = {
  root: '/var/www',
  mappings: [{ local: 'public', remote: 'html' }, { local: 'app', remote: '' }],
} as Server;

describe('toRemotePath', () => {
  it('aplica o Mapeamento relativo à Raiz do servidor', () => {
    expect(toRemotePath(server, 'public/css/a.css')).toBe('/var/www/html/css/a.css');
    expect(toRemotePath(server, 'app/x.php')).toBe('/var/www/x.php');
  });
  it('não casa prefixo parcial nem caminho fora do projeto', () => {
    expect(toRemotePath(server, 'publico/a')).toBeUndefined();
    expect(toRemotePath(server, '../a')).toBeUndefined();
  });
});

const isExcluded = (path: string, patterns: string[]) => exclusionFilter(patterns)(path);

describe('exclusionFilter', () => {
  it('aplica o padrão de fábrica em qualquer nível', () => {
    expect(isExcluded('a/node_modules/b/c.js', [])).toBe(true);
    for (const path of ['.env', 'app/.env', '.env.production']) expect(isExcluded(path, [])).toBe(true);
    expect(isExcluded('src/env.ts', [])).toBe(false);
    expect(isExcluded('.git/config', [])).toBe(true);
  });
  it('distingue padrões com e sem barra', () => {
    expect(isExcluded('logs/x/a.log', ['*.log'])).toBe(true);
    expect(isExcluded('storage/cache/a/b', ['storage/cache/**'])).toBe(true);
    expect(isExcluded('app/storage/cache/a', ['storage/cache/**'])).toBe(false);
    expect(isExcluded('uploads/a.png', ['uploads/'])).toBe(true);
  });
});

describe('toLocalPaths', () => {
  const base: Server = {
    name: 'a', isDefault: true, root: '/var/www', connection: { kind: 'alias', alias: 'a' }, exclude: [],
    mappings: [{ local: 'public', remote: 'html' }, { local: 'app', remote: '' }],
  };

  it('devolve o caminho local de cada Mapeamento que alcança o caminho', () => {
    expect(toLocalPaths(base, '/var/www/x.php')).toEqual(['app/x.php']);
    expect(toLocalPaths(base, '/var/www/html/a.css')).toEqual(['public/a.css', 'app/html/a.css']);
    expect(toLocalPaths(base, '/var/www')).toEqual(['app']);
    expect(toLocalPaths(base, '/etc/passwd')).toEqual([]);
  });

  it('a raiz do projeto é o caminho vazio', () => {
    const whole = { ...base, mappings: [{ local: '', remote: 'site' }] };
    expect(toLocalPaths(whole, '/var/www/site')).toEqual(['']);
    expect(toLocalPaths(whole, '/var/www')).toEqual([]);
  });
});
