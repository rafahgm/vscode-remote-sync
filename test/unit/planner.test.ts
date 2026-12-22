import { describe, expect, it } from 'vitest';
import { classifyWithoutRecord } from '../../src/transfer/planner';

const source = { size: 10, mtime: 100 };

describe('classifyWithoutRecord', () => {
  it.each([
    ['destino ausente', undefined, 'transfer'],
    ['tamanho e data iguais', { size: 10, mtime: 100 }, 'identical'],
    ['destino mais antigo', { size: 9, mtime: 99 }, 'transfer'],
    ['mesma data, tamanho diferente', { size: 9, mtime: 100 }, 'transfer'],
    ['destino mais novo', { size: 10, mtime: 101 }, 'conflict'],
  ])('%s', (_, destination, expected) => {
    expect(classifyWithoutRecord(source, destination)).toBe(expected);
  });
});
