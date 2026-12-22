import { describe, expect, it } from 'vitest';
import { classify } from '../../src/transfer/planner';

const source = { size: 10, mtime: 100 };

describe('classify sem Registro', () => {
  it.each([
    ['destino ausente', undefined, 'transfer'],
    ['tamanho e data iguais', { size: 10, mtime: 100 }, 'identical'],
    ['destino mais antigo', { size: 9, mtime: 99 }, 'transfer'],
    ['mesma data, tamanho diferente', { size: 9, mtime: 100 }, 'transfer'],
    ['destino mais novo', { size: 10, mtime: 101 }, 'conflict'],
  ])('%s', (_, destination, expected) => {
    expect(classify(source, destination)).toBe(expected);
  });
});

describe('classify com Registro', () => {
  const record = { source: { size: 10, mtime: 100 }, destination: { size: 10, mtime: 200 } };
  it.each([
    ['nada mudou', source, record.destination, 'identical'],
    ['só a origem mudou', { size: 11, mtime: 300 }, record.destination, 'transfer'],
    ['origem voltou no tempo', { size: 10, mtime: 50 }, record.destination, 'transfer'],
    ['só o destino mudou', source, { size: 10, mtime: 250 }, 'conflict'],
    ['destino mudou, mesmo sendo mais antigo', { size: 11, mtime: 500 }, { size: 8, mtime: 150 }, 'conflict'],
    ['os dois ficaram iguais', { size: 12, mtime: 400 }, { size: 12, mtime: 400 }, 'identical'],
    ['destino apagado', source, undefined, 'transfer'],
  ])('%s', (_, from, to, expected) => {
    expect(classify(from, to, record)).toBe(expected);
  });
});
