// Versiona, escreve o CHANGELOG a partir dos commits, faz o commit e cria a tag. Não faz push.
// Argumentos extras vão para o commit-and-tag-version, como --dry-run e --release-as 1.0.0.
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' });

function stop(message) {
  console.error(`Release não iniciado: ${message}`);
  process.exit(1);
}

if (git('branch', '--show-current') !== 'main') stop('mude para a branch main.');
if (git('status', '--porcelain')) stop('há mudanças sem commit.');
run('git', 'fetch', '--quiet', 'origin', 'main');
if (git('rev-list', '--count', 'HEAD..origin/main') !== '0') stop('a main local está atrás de origin/main.');

let last;
try {
  last = git('describe', '--tags', '--abbrev=0', '--match', 'v*');
} catch {
  stop('nenhuma tag vX.Y.Z encontrada; rode "git fetch --tags".');
}
// Sem isto, commits só de ci/docs/chore gerariam uma versão com o CHANGELOG vazio.
const messages = git('log', `${last}..HEAD`, '--format=%B%x00').split('\0');
const releasable = /^(feat|fix|perf|revert)(\([^)]*\))?!?:|^\w+(\([^)]*\))?!:|^BREAKING[ -]CHANGE:/m;
if (!messages.some((message) => releasable.test(message))) {
  stop(`não há commit feat, fix, perf, revert ou com quebra de compatibilidade desde ${last}.`);
}

run('npm', 'run', 'typecheck');
run('npm', 'test');
run('npx', '--no-install', 'commit-and-tag-version', ...process.argv.slice(2));

if (!process.argv.includes('--dry-run')) {
  console.log('\nConfira o CHANGELOG.md e publique com:\n\n  git push --follow-tags origin main\n');
}
