import { describe, expect, it } from 'vitest';
import { expandTokens, parseHop } from '../../src/ssh/resolveConnection';

describe('parseHop', () => {
  it.each([
    ['bastion', { host: 'bastion' }],
    ['ana@bastion:2222', { host: 'bastion', user: 'ana', port: 2222 }],
    ['ssh://ana@bastion:2222/', { host: 'bastion', user: 'ana', port: 2222 }],
    ['[2001:db8::1]:22', { host: '2001:db8::1', port: 22 }],
    ['2001:db8::1', { host: '2001:db8::1' }],
  ])('lê %s', (spec, expected) => {
    expect(parseHop(spec)).toEqual(expected);
  });

  it('recusa um host que viraria opção do ssh', () => {
    expect(() => parseHop('-oProxyCommand=x')).toThrow(/Invalid ProxyJump/);
  });
});

describe('expandTokens', () => {
  const tokens = { h: 'host', p: '22', r: 'ana', n: 'alias' };

  it('expande de uma vez, sem reexpandir', () => {
    expect(expandTokens('nc %h %p # %r@%n %%h', tokens)).toBe('nc host 22 # ana@alias %h');
  });

  it('recusa marcador desconhecido e valor que o shell interpretaria', () => {
    expect(() => expandTokens('x %C', tokens)).toThrow(/Unsupported token/);
    expect(() => expandTokens('x %h', { ...tokens, h: 'a;rm' })).toThrow(/Unsafe value/);
  });
});
