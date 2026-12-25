import picomatch from 'picomatch';

export const DEFAULT_EXCLUSIONS = ['.git', '.vscode', 'node_modules', '.DS_Store', '.env', '.env.*'];

/**
 * Padrões sem "/" valem em qualquer nível; com "/", a partir da raiz do projeto.
 * Excluir uma pasta exclui tudo dentro dela.
 */
export function exclusionFilter(patterns: string[]): (localPath: string) => boolean {
  const matchers = [...DEFAULT_EXCLUSIONS, ...patterns].map((pattern) => {
    const clean = pattern.replace(/^\/|\/$/g, '');
    return picomatch(clean, { dot: true, basename: !pattern.replace(/\/$/, '').includes('/') });
  });
  return (localPath) => {
    const segments = localPath.split('/');
    return segments.some((_, i) => {
      const prefix = segments.slice(0, i + 1).join('/');
      return matchers.some((matches) => matches(prefix));
    });
  };
}
