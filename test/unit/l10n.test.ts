import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { t } from '../../src/l10n';

const root = join(import.meta.dirname, '../..');
const json = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8')) as Record<string, string>;
const placeholders = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort();

/** As mensagens passadas como literal para t(). */
function messages(): string[] {
  const files = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  return files.flatMap((file) => {
    const text = readFileSync(join(root, 'src', file), 'utf8');
    return [...text.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\(.)/g, '$1'));
  });
}

describe('tradução', () => {
  it('o pt-BR cobre exatamente as mensagens do código, com os mesmos marcadores', () => {
    const bundle = json('l10n/bundle.l10n.pt-br.json');
    expect(Object.keys(bundle).sort()).toEqual([...new Set(messages())].sort());
    for (const [english, translated] of Object.entries(bundle)) {
      expect(placeholders(translated), english).toEqual(placeholders(english));
    }
  });

  it('o manifesto tem todas as chaves nos dois idiomas', () => {
    const used = [...readFileSync(join(root, 'package.json'), 'utf8').matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]);
    for (const file of ['package.nls.json', 'package.nls.pt-br.json']) {
      expect(Object.keys(json(file)).sort(), file).toEqual([...used].sort());
    }
  });

  it('preenche os marcadores sem tradutor', () => {
    expect(t('{0} of {1}', 1, 'two')).toBe('1 of two');
  });
});
