import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from '../../src/config/types';
import { collect } from '../../src/transfer/collect';
import { isSafeName } from '../../src/transfer/fs';
import { Registro } from '../../src/transfer/registro';

const dir = mkdtempSync(join(tmpdir(), 'remote-sync-unit-'));
const project = join(dir, 'project');
const server = (mappings = [{ local: '', remote: '' }]) => ({ root: '/srv', mappings }) as Server;

beforeAll(() => {
  for (const path of ['public/css', 'storage/app', 'node_modules/x', 'logs']) {
    mkdirSync(join(project, path), { recursive: true });
  }
  for (const path of ['public/css/a.css', 'storage/app/f.txt', 'node_modules/x/i.js', 'logs/a.log', 'raiz.php']) {
    writeFileSync(join(project, path), path);
  }
  symlinkSync('../storage/app', join(project, 'public/storage'));
  symlinkSync('..', join(project, 'public/css/volta'));
  symlinkSync('nada', join(project, 'public/quebrado'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const collectForUpload = (projectRoot: string, selected: string[], s: Server, exclude: string[]) =>
  collect({ direction: 'upload', projectRoot, selected, server: s, exclude });

const paths = async (selected: string[], s = server(), exclude: string[] = ['*.log']) =>
  (await collectForUpload(project, selected, s, exclude)).items.map((i) => i.localPath).sort();

describe('collectForUpload', () => {
  it('segue links, vai pelos dois caminhos e termina em laços', async () => {
    const { items, warnings } = await collectForUpload(project, [''], server(), ['*.log']);
    expect(items.map((i) => i.localPath).sort()).toEqual([
      'public/css/a.css', 'public/storage/f.txt', 'raiz.php', 'storage/app/f.txt',
    ]);
    expect(warnings.join()).toMatch(/loop.*public\/css\/volta/);
    expect(warnings.join()).toMatch(/broken/);
  });

  it('desce só até as pastas mapeadas', async () => {
    const mapped = server([{ local: 'storage/app', remote: 'files' }]);
    const { items, unmapped } = await collectForUpload(project, [''], mapped, []);
    expect(items.map((i) => i.destinationPath)).toEqual(['/srv/files/f.txt']);
    expect(unmapped).toBe(1); // raiz.php
  });

  it('não repete itens de seleções sobrepostas nem inclui excluídos', async () => {
    expect(await paths(['storage', 'storage/app/f.txt', 'logs', 'node_modules'])).toEqual(['storage/app/f.txt']);
  });
});

describe('Registro', () => {
  const state = { local: { size: 1, mtime: 2 }, remote: { size: 1, mtime: 3 } };

  it('persiste e ignora o registro de outro destino', async () => {
    const file = join(dir, 'registro', 'p.json');
    const first = await Registro.load(file);
    first.set('hml', 'a', 'u@h:22/srv/a', state);
    await first.save();
    const second = await Registro.load(file);
    expect(second.get('hml', 'a', 'u@h:22/srv/a')).toMatchObject(state);
    expect(second.get('hml', 'a', 'u@h:22/outra/a')).toBeUndefined();
    expect(second.get('prod', 'a', 'u@h:22/srv/a')).toBeUndefined();
  });

  it('guarda uma cópia do arquivo ilegível e recomeça', async () => {
    const file = join(dir, 'ruim.json');
    writeFileSync(file, '{');
    let backup = '';
    await Registro.load(file, (path) => (backup = path));
    expect(readFileSync(backup, 'utf8')).toBe('{');
  });
});

describe('nomes vindos do Servidor', () => {
  it('recusa o que sairia da pasta, conforme o sistema local', () => {
    expect(isSafeName('a/b', 'linux')).toBe(false);
    expect(isSafeName('a\\b', 'linux')).toBe(true);
    for (const name of ['..\\..\\x', 'C:x', 'a.txt:fluxo']) expect(isSafeName(name, 'win32')).toBe(false);
    expect(isSafeName('a.txt', 'win32')).toBe(true);
  });
});
