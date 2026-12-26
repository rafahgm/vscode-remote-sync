import { describe, expect, it } from 'vitest';
import { defaultServer, findDefault, parseConfig } from '../../src/config/parseConfig';

const server = (extra: object = {}) => ({
  name: 'hml', sshHost: 'hml', root: '/var/www', mappings: [{ local: '.', remote: 'site' }], ...extra,
});
const parse = (...servers: object[]) => parseConfig(JSON.stringify({ servers }));

describe('parseConfig', () => {
  it('aceita comentários e vírgula sobrando', () => {
    const config = parseConfig(`{ // c
      "servers": [${JSON.stringify(server())},],
    }`);
    expect(config.servers[0].mappings).toEqual([{ local: '', remote: 'site' }]);
  });

  it.each([
    ['dois padrões', [server({ default: true }), server({ name: 'b', default: true })], /only one default/],
    ['nomes repetidos', [server(), server()], /more than one Server/],
    ['alias e inline', [server({ host: 'x' })], /not both/],
    ['alias que vira opção', [server({ sshHost: '-oProxyCommand=x' })], /invalid characters/],
    ['raiz relativa', [server({ root: 'www' })], /absolute path/],
    ['remoto fora da raiz', [server({ mappings: [{ local: '.', remote: '../x' }] })], /stays inside/],
    ['sobreposição', [server({ mappings: [{ local: '.', remote: 'a' }, { local: 'b', remote: 'b' }] })], /Overlapping/],
    ['campo com erro de digitação', [server({ exlude: [] })], /Unknown field/],
  ])('recusa %s', (_, servers, message) => {
    expect(() => parse(...servers)).toThrow(message);
  });

  it('aponta a linha do JSON inválido', () => {
    expect(() => parseConfig('{\n  "servers": [ }')).toThrow(/line 2/);
  });

  it('usa o único Servidor como padrão, mas não adivinha entre dois', () => {
    expect(defaultServer(parse(server())).name).toBe('hml');
    expect(() => defaultServer(parse(server(), server({ name: 'b' })))).toThrow(/default Server/);
  });

  it('a escolha da pessoa vale mais que o padrão da configuração, enquanto o Servidor existir', () => {
    const config = parse(server({ default: true }), server({ name: 'b' }));
    expect(defaultServer(config, 'b').name).toBe('b');
    expect(defaultServer(config, 'removido').name).toBe('hml');
  });

  it('sem padrão na configuração, só há um depois da escolha', () => {
    const config = parse(server(), server({ name: 'b' }));
    expect(findDefault(config)).toBeUndefined();
    expect(findDefault(config, 'b')?.name).toBe('b');
  });
});
