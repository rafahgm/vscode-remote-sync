import { describe, expect, it } from 'vitest';
import { defaultServer, parseConfig } from '../../src/config/parseConfig';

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
    ['dois padrões', [server({ default: true }), server({ name: 'b', default: true })], /um Servidor padrão/],
    ['nomes repetidos', [server(), server()], /mais de um Servidor/],
    ['alias e inline', [server({ host: 'x' })], /não os dois/],
    ['alias que vira opção', [server({ sshHost: '-oProxyCommand=x' })], /inválidos/],
    ['raiz relativa', [server({ root: 'www' })], /absoluto/],
    ['remoto fora da raiz', [server({ mappings: [{ local: '.', remote: '../x' }] })], /não saia/],
    ['sobreposição', [server({ mappings: [{ local: '.', remote: 'a' }, { local: 'b', remote: 'b' }] })], /sobrepostos/],
    ['campo com erro de digitação', [server({ exlude: [] })], /desconhecido/],
  ])('recusa %s', (_, servers, message) => {
    expect(() => parse(...servers)).toThrow(message);
  });

  it('aponta a linha do JSON inválido', () => {
    expect(() => parseConfig('{\n  "servers": [ }')).toThrow(/linha 2/);
  });

  it('usa o único Servidor como padrão, mas não adivinha entre dois', () => {
    expect(defaultServer(parse(server())).name).toBe('hml');
    expect(() => defaultServer(parse(server(), server({ name: 'b' })))).toThrow(/padrão/);
  });
});
