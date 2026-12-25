import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { t } from '../l10n';

const run = promisify(execFile);

export interface KnownKey {
  marker?: string;
  type: string;
  key: string;
}

export type HostKeyStatus = 'trusted' | 'unknown' | 'changed' | 'revoked';

/** Nome sob o qual o host aparece no known_hosts. */
export function hostSpec(host: string, port: number, alias?: string): string {
  if (alias) return alias;
  return port === 22 ? host.toLowerCase() : `[${host.toLowerCase()}]:${port}`;
}

export async function lookupKnownKeys(files: string[], spec: string): Promise<KnownKey[]> {
  const keys: KnownKey[] = [];
  for (const file of files) {
    let output: string;
    try {
      // ssh-keygen entende entradas com hash (HashKnownHosts).
      ({ stdout: output } = await run('ssh-keygen', ['-F', spec, '-f', file]));
    } catch (error) {
      // Sai com 1 quando não encontra, e falha também se o arquivo não existe.
      if ((error as { code?: unknown }).code === 'ENOENT') {
        throw new Error(t('The ssh-keygen command was not found; install the OpenSSH client.'));
      }
      continue;
    }
    for (const line of output.split('\n')) {
      if (!line.trim() || line.startsWith('#')) continue;
      const fields = line.trim().split(/\s+/);
      const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
      const [, type, key] = fields;
      if (type && key) keys.push({ marker, type, key });
    }
  }
  return keys;
}

export function checkHostKey(known: KnownKey[], presented: Buffer): HostKeyStatus {
  const key = presented.toString('base64');
  if (known.some((k) => k.marker === '@revoked' && k.key === key)) return 'revoked';
  const plain = known.filter((k) => !k.marker);
  if (plain.some((k) => k.key === key)) return 'trusted';
  return plain.length ? 'changed' : 'unknown';
}

/** Pede primeiro os algoritmos já conhecidos, para não acusar troca de chave à toa. */
export function hostKeyAlgorithms(known: KnownKey[]): string[] {
  const supported = [
    'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
    'rsa-sha2-512', 'rsa-sha2-256',
  ];
  const preferred = known
    .filter((k) => !k.marker)
    .flatMap((k) => (k.type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [k.type]))
    .filter((type) => supported.includes(type) || type === 'ssh-rsa');
  return [...new Set([...preferred, ...supported])];
}

export function keyType(key: Buffer): string {
  return key.toString('ascii', 4, 4 + key.readUInt32BE(0));
}

export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export async function addKnownKey(file: string, spec: string, key: Buffer): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const current = await readFile(file, 'utf8').catch(() => '');
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  await appendFile(file, `${separator}${spec} ${keyType(key)} ${key.toString('base64')}\n`, { mode: 0o600 });
}
