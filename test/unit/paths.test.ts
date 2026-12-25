import { describe, expect, it } from 'vitest';
import type { Server } from '../../src/config/types';
import { exclusionFilter } from '../../src/paths/exclusions';
import { toRemotePath } from '../../src/paths/mapping';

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
