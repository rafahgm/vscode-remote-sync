// Os comandos de transferência e a view Conflitos contra um servidor real; só o VS Code é simulado.
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sh, startSshServer, type SshServer } from './sshServer';

const ui = vi.hoisted(() => ({ messages: [] as string[], answer: undefined as string | undefined, project: '',
  cancel: false, onProgress: undefined as (() => void) | undefined, documents: [] as object[],
  pick: undefined as string | undefined, diffs: [] as { path: string }[],
  input: undefined as string | undefined,
  rename: undefined as ((from: unknown, to: unknown, options: unknown) => Promise<void>) | undefined,
}));

vi.mock('vscode', async () => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const uri = (fsPath: string, scheme = 'file') => ({ scheme, fsPath, path: fsPath, toString: () => fsPath });
  class FileSystemError extends Error {
    constructor(public code = 'FileNotFound', message = code) {
      super(message);
    }
    static FileNotFound = (message: string) => new FileSystemError('FileNotFound', message);
    static FileExists = (message: string) => new FileSystemError('FileExists', message);
    static NoPermissions = (message: string) => new FileSystemError('NoPermissions', message);
    static Unavailable = (message: string) => new FileSystemError('Unavailable', message);
  }
  const folder = () => ({ uri: uri(ui.project), name: 'projeto' });
  const show = async (message: string) => {
    ui.messages.push(message);
    return ui.answer;
  };
  return {
    FileSystemError,
    env: { language: 'en' },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    WorkspaceEdit: class {
      renames: unknown[][] = [];
      renameFile(...args: unknown[]) {
        this.renames.push(args);
      }
    },
    ProgressLocation: { Notification: 15 },
    ThemeIcon: class {},
    TreeItem: class {
      constructor(public label: string, public collapsibleState?: number) {}
    },
    EventEmitter: class {
      event = () => {};
      fire() {}
    },
    Uri: {
      file: uri,
      from: (parts: { path: string }) => ({ ...parts }),
      joinPath: (u: { fsPath: string }, p: string) => uri(path.join(u.fsPath, p)),
    },
    commands: {
      executeCommand: async (command: string, left: { path: string }) => {
        if (command === 'vscode.diff') ui.diffs.push(left);
      },
    },
    window: {
      createOutputChannel: () => ({ info() {}, warn() {}, error() {}, show() {} }),
      showErrorMessage: show,
      showWarningMessage: show,
      showInformationMessage: show,
      showInputBox: async () => ui.input,
      showQuickPick: async (items: { label: string }[]) => items.find((i) => i.label === ui.pick),
      setStatusBarMessage: (m: string) => void ui.messages.push(m),
      withProgress: (_: unknown, task: (p: object, t: object) => unknown) =>
        task({ report: () => ui.onProgress?.() }, { get isCancellationRequested() { return ui.cancel; } }),
    },
    workspace: {
      textDocuments: ui.documents,
      get workspaceFolders() {
        return [folder()];
      },
      applyEdit: async (edit: { renames: unknown[][] }) => {
        for (const [from, to, options] of edit.renames) await ui.rename!(from, to, options);
        return true;
      },
      getWorkspaceFolder: folder,
      fs: {
        readFile: async (u: { fsPath: string }) => fs.readFile(u.fsPath),
        stat: async (u: { fsPath: string }) => ({ type: (await fs.stat(u.fsPath)).isDirectory() ? 2 : 1 }),
      },
    },
  };
});

const { App } = await import('../../src/app');
const { compare, transfer } = await import('../../src/commands/transfer');
const { overwrite, skip } = await import('../../src/commands/conflicts');
const { deleteEntry, downloadEntry, renameEntry } = await import('../../src/commands/browser');
const { remotePath, remoteUri } = await import('../../src/browser/remoteFsProvider');
const vscode = await import('vscode');

const dir = mkdtempSync(join(tmpdir(), 'remote-sync-cmd-'));
const project = join(dir, 'projeto');
const key = join(dir, 'key');
let server: SshServer;
let app: InstanceType<typeof App>;
const previous = { HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };

function write(path: string, content: string, mtime = 1_700_000_000) {
  mkdirSync(dirname(join(project, path)), { recursive: true });
  writeFileSync(join(project, path), content);
  utimesSync(join(project, path), mtime, mtime);
}

function configure(root: string) {
  write('.vscode/sftp-file-sync.json', JSON.stringify({
    exclude: ['*.log'],
    servers: [{
      name: 'HML', host: '127.0.0.1', port: server.port, username: 'deploy', privateKey: key,
      root, mappings: [{ local: '.', remote: 'site' }],
    }],
  }));
}

async function send(...paths: string[]) {
  ui.messages = [];
  const uris = paths.map((p) => vscode.Uri.file(join(project, p)));
  await transfer(app, 'upload', false, uris[0], uris);
  return ui.messages.join('\n');
}

async function receive(...paths: string[]) {
  ui.messages = [];
  const uris = paths.map((p) => vscode.Uri.file(join(project, p)));
  await transfer(app, 'download', false, uris[0], uris);
  return ui.messages.join('\n');
}

const conflicts = () => app.conflicts.getChildren();
const cat = (path: string) => server.run(`cat '/var/www/${path}'`);

beforeAll(async () => {
  // HOME temporário: o known_hosts real não é tocado.
  process.env.HOME = join(dir, 'home');
  delete process.env.SSH_AUTH_SOCK;
  expect(homedir()).toBe(join(dir, 'home'));
  sh('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  server = await startSshServer('comando', [`${key}.pub`]);

  ui.project = project;
  configure('/var/www');
  write('a.txt', 'a1');
  write('sub/b.txt', 'b1');
  write('sub/fundo/c.txt', 'c1');
  write('debug.log', 'x');
  write('node_modules/x.js', 'x');
  symlinkSync('sub/fundo', join(project, 'atalho'));

  const values = new Map<string, string>();
  const state = new Map<string, unknown>();
  app = new App({
    workspaceState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => void state.set(key, value),
    },
    globalStorageUri: { fsPath: join(dir, 'storage') },
    secrets: {
      get: async (k: string) => values.get(k),
      store: async (k: string, v: string) => void values.set(k, v),
      delete: async (k: string) => void values.delete(k),
    },
  } as never);
  ui.answer = 'Trust';
}, 180_000);

afterAll(() => {
  Object.assign(process.env, previous);
  if (previous.SSH_AUTH_SOCK === undefined) delete process.env.SSH_AUTH_SOCK;
  app?.pool.dispose();
  try { server?.remove(); } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe('Upload', () => {
  it('envia o projeto, respeitando Exclusões', async () => {
    expect(await send('')).toContain('4 uploaded, 0 identical.');
    ui.answer = undefined;
    expect(server.run('cd /var/www/site && find . -type f | sort')).toBe(
      './a.txt\n./atalho/c.txt\n./sub/b.txt\n./sub/fundo/c.txt',
    );
  });

  it('não envia nada na segunda vez', async () => {
    expect(await send('')).toContain('0 uploaded, 4 identical.');
  });

  it('acusa Conflito quando o servidor mudou e o local mudou depois', async () => {
    server.run('printf remoto > /var/www/site/a.txt');
    write('a.txt', 'local, mais novo que tudo', 2_000_000_000);
    write('sub/b.txt', 'b2', 2_000_000_000);
    server.run('printf extra > /var/www/site/so-no-servidor.txt');

    expect(await send('')).toContain('1 uploaded, 2 identical, 1 Conflict(s).');
    expect(cat('site/a.txt')).toBe('remoto');
    expect(cat('site/sub/b.txt')).toBe('b2');
    expect(cat('site/so-no-servidor.txt')).toBe('extra');
    expect(conflicts().map((c) => c.item.localPath)).toEqual(['a.txt']);
  });

  it('Pular só tira da lista; o Conflito volta no próximo Upload', async () => {
    skip(app, conflicts()[0]);
    expect(conflicts()).toEqual([]);
    expect(await send('')).toContain('1 Conflict(s)');
  });

  it('Sobrescrever pergunta de novo se o servidor mudou outra vez', async () => {
    server.run('printf outra-vez > /var/www/site/a.txt');
    ui.messages = [];
    await overwrite(app, conflicts()[0]);
    expect(ui.messages.join()).toContain('changed again');
    expect(cat('site/a.txt')).toBe('outra-vez');

    await overwrite(app, conflicts()[0]);
    expect(cat('site/a.txt')).toBe('local, mais novo que tudo');
    expect(conflicts()).toEqual([]);
  });

  it('registra o que encontrou igual sem ter enviado', async () => {
    write('igual.txt', 'mesmo');
    server.run('printf mesmo > /var/www/site/igual.txt && touch -d @1700000000 /var/www/site/igual.txt');
    expect(await send('igual.txt')).toContain('is already identical');
    server.run('printf remoto > /var/www/site/igual.txt');
    write('igual.txt', 'local', 2_000_000_000);
    ui.answer = undefined; // fecha a janela do Conflito
    expect(await send('igual.txt')).toContain('changed on HML');
    expect(cat('site/igual.txt')).toBe('remoto');
  });

  it('usa o Registro mesmo quando o servidor não aceita preservar a data', async () => {
    server.run('printf v > /var/www/site/alheio.txt && chmod 666 /var/www/site/alheio.txt', 'root');
    server.run('touch -d @1600000000 /var/www/site/alheio.txt', 'root');
    write('alheio.txt', 'conteudo');
    expect(await send('alheio.txt')).toContain('uploaded to HML');
    expect(server.run('stat -c %Y /var/www/site/alheio.txt')).not.toBe('1700000000');
    expect(await send('alheio.txt')).toContain('is already identical');
  });

  it('segue depois de um erro em um arquivo', async () => {
    server.run('printf x > /var/www/site/protegido.txt && chmod 644 /var/www/site/protegido.txt && touch -d @1600000000 /var/www/site/protegido.txt', 'root');
    write('protegido.txt', 'novo');
    write('depois.txt', 'ok');
    expect(await send('protegido.txt', 'depois.txt')).toContain('1 uploaded, 0 identical, 1 error(s)');
    expect(cat('site/depois.txt')).toBe('ok');
  });

  it('ignora o Registro de outra Raiz do servidor', async () => {
    server.run('mkdir -p /var/www/v2/site && printf antigo > /var/www/v2/site/a.txt && touch -d @1600000000 /var/www/v2/site/a.txt');
    configure('/var/www/v2');
    expect(await send('a.txt')).toContain('uploaded to HML');
    configure('/var/www');
  });

  it('reconecta depois que a conexão cai', async () => {
    // Falha se não houver sessão para derrubar, o que invalidaria o teste.
    server.run("pkill -f '^sshd[^ ]*: deploy'", 'root');
    await new Promise((r) => setTimeout(r, 500));
    write('nova.txt', 'n');
    expect(await send('nova.txt')).toContain('uploaded to HML');
    expect(existsSync(join(dir, 'storage', 'registro'))).toBe(true);
  });

  it('segue a umask em arquivo novo e mantém as permissões ao sobrescrever', async () => {
    write('modo.sh', 'um');
    await send('modo.sh');
    expect(server.run('stat -c %a /var/www/site/modo.sh')).toBe('644');
    server.run('chmod 755 /var/www/site/modo.sh');
    write('modo.sh', 'dois', 1_700_000_100);
    expect(await send('modo.sh')).toContain('uploaded to HML');
    expect(server.run('stat -c "%a %Y" /var/www/site/modo.sh')).toBe('755 1700000100');
  });

  it('envia arquivo vazio e nome com espaços', async () => {
    write('com espaço/a b.txt', '');
    expect(await send('com espaço')).toContain('1 uploaded');
    expect(server.run("stat -c %s '/var/www/site/com espaço/a b.txt'")).toBe('0');
  });

  it('recusa destino que é pasta', async () => {
    server.run('mkdir -p /var/www/site/eh-pasta');
    write('eh-pasta', 'x');
    expect(await send('eh-pasta')).toContain('is not a file');
  });

  it('não diz que está igual quando o Upload é cancelado', async () => {
    write('cancelado.txt', 'x');
    ui.cancel = true;
    const output = await send('cancelado.txt');
    ui.cancel = false;
    expect(output).toContain('Upload cancelled');
    expect(output).not.toContain('identical');
  });

  it('uma pasta local ilegível não impede o resto', async () => {
    write('perm/ok.txt', 'ok');
    write('perm/fechada/x.txt', 'x');
    chmodSync(join(project, 'perm/fechada'), 0);
    try {
      expect(await send('perm')).toContain('1 uploaded, 0 identical, 1 error(s)');
      expect(cat('site/perm/ok.txt')).toBe('ok');
    } finally {
      chmodSync(join(project, 'perm/fechada'), 0o755);
    }
  });

  it('Sobrescrever salva antes o que está alterado no editor', async () => {
    write('editado.txt', 'v1');
    await send('editado.txt');
    server.run('printf remoto > /var/www/site/editado.txt');
    write('editado.txt', 'v2 local', 2_000_000_000);
    await send('editado.txt', 'a.txt');
    const conflict = conflicts().find((c) => c.item.localPath === 'editado.txt')!;
    const document = {
      isDirty: true,
      uri: vscode.Uri.file(join(project, 'editado.txt')),
      save: async () => {
        writeFileSync(join(project, 'editado.txt'), 'mesclado no diff');
        document.isDirty = false;
        return true;
      },
    };
    ui.documents.push(document);
    await overwrite(app, conflict);
    ui.documents.length = 0;
    expect(cat('site/editado.txt')).toBe('mesclado no diff');
  });

  it('termina e avisa quando a conexão cai no meio do lote', async () => {
    write('lote/0-grande.bin', 'x'.repeat(40 * 1024 * 1024));
    for (let i = 1; i <= 60; i++) write(`lote/${i}.txt`, String(i));
    ui.onProgress = () => {
      ui.onProgress = undefined;
      server.run("pkill -f '^sshd[^ ]*: deploy'", 'root');
    };
    const output = await send('lote');
    ui.onProgress = undefined;
    expect(output).toContain('The connection was lost');
    expect(await send('lote')).not.toContain('error');
  }, 60_000);
});

/** Cria no servidor, como o usuário do SSH, com data antiga (mais velha que a dos testes). */
function publish(path: string, content: string, mtime = 1_600_000_000) {
  server.run(
    `mkdir -p "$(dirname '/var/www/site/${path}')" && printf '%s' '${content}' > '/var/www/site/${path}' ` +
      `&& touch -d @${mtime} '/var/www/site/${path}'`,
  );
}

const read = (path: string) => readFileSync(join(project, path), 'utf8');
const temporaries = () => readdirSync(join(dir, 'storage', 'tmp'));

describe('Download', () => {
  beforeAll(() => {
    app.conflicts.getChildren().forEach((c) => skip(app, c));
    ui.answer = undefined;
  });

  it('traz arquivos novos do servidor, respeitando Exclusões, sem apagar os locais', async () => {
    publish('down/a.txt', 'remoto-a');
    publish('down/novo/b.txt', 'remoto-b');
    publish('down/vazio', '');
    publish('down/x.log', 'log');
    publish('down/node_modules/y.js', 'y');
    write('down/so-local.txt', 'meu');

    expect(await receive('down')).toContain('3 downloaded, 0 identical.');
    expect(read('down/a.txt')).toBe('remoto-a');
    expect(read('down/novo/b.txt')).toBe('remoto-b');
    expect(read('down/vazio')).toBe('');
    expect(statSync(join(project, 'down/a.txt')).mtimeMs).toBe(1_600_000_000_000);
    expect(existsSync(join(project, 'down/x.log'))).toBe(false);
    expect(existsSync(join(project, 'down/node_modules'))).toBe(false);
    expect(read('down/so-local.txt')).toBe('meu');
    expect(temporaries()).toEqual([]);
  });

  it('o Registro vale nos dois sentidos', async () => {
    expect(await send('down')).toContain('1 uploaded, 3 identical.'); // só o so-local
    expect(await receive('down')).toContain('0 downloaded, 4 identical.');
    // Enviado e depois mudado no servidor: baixa sem perguntar.
    publish('down/so-local.txt', 'mudou no servidor', 1_800_000_000);
    expect(await receive('down')).toContain('1 downloaded, 3 identical.');
    expect(read('down/so-local.txt')).toBe('mudou no servidor');
    expect(await send('down')).toContain('0 uploaded, 4 identical.');
  });

  it('vale mesmo quando o servidor não aceitou preservar a data', async () => {
    expect(await receive('alheio.txt')).toContain('is already identical');
  });

  it('mantém as permissões do arquivo local', async () => {
    chmodSync(join(project, 'down/a.txt'), 0o755);
    publish('down/a.txt', 'remoto-a2');
    await receive('down/a.txt');
    expect(read('down/a.txt')).toBe('remoto-a2');
    expect(statSync(join(project, 'down/a.txt')).mode & 0o777).toBe(0o755);
  });

  it('não sobrescreve mudança local, e Sobrescrever altera o local, não o servidor', async () => {
    write('down/a.txt', 'minha mudança', 1_500_000_000); // mais antiga: o Registro é que acusa
    expect(await receive('down')).toContain('1 Conflict(s)');
    expect(read('down/a.txt')).toBe('minha mudança');
    const [conflict] = conflicts();
    expect(conflict.direction).toBe('download');
    await overwrite(app, conflict);
    expect(read('down/a.txt')).toBe('remoto-a2');
    expect(cat('site/down/a.txt')).toBe('remoto-a2');
    expect(conflicts()).toEqual([]);
  });

  it('trata o que não foi salvo no editor como mudança local', async () => {
    publish('down/a.txt', 'remoto-a3');
    const document = {
      isDirty: true,
      uri: vscode.Uri.file(join(project, 'down/a.txt')),
      save: async () => {
        writeFileSync(join(project, 'down/a.txt'), 'digitado sem salvar');
        document.isDirty = false;
        return true;
      },
    };
    ui.documents.push(document);
    const output = await receive('down/a.txt');
    ui.documents.length = 0;
    expect(output).toContain('changed in the project');
    expect(read('down/a.txt')).toBe('digitado sem salvar');
  });

  it('não sobrescreve um arquivo editado enquanto era baixado', async () => {
    publish('durante/0-grande.bin', 'ignorado');
    server.run('head -c 30000000 /dev/zero > /var/www/site/durante/0-grande.bin');
    publish('durante/1.txt', 'um');
    write('durante/0-grande.bin', 'antigo', 1_500_000_000);
    ui.onProgress = () => {
      ui.onProgress = undefined;
      writeFileSync(join(project, 'durante/0-grande.bin'), 'editado no meio');
    };
    expect(await receive('durante')).toContain('1 Conflict(s)');
    ui.onProgress = undefined;
    expect(read('durante/0-grande.bin')).toBe('editado no meio');
    expect(temporaries()).toEqual([]);
  });

  it('não corrompe o arquivo local quando a conexão cai', async () => {
    publish('queda/1.txt', 'um');
    server.run('head -c 40000000 /dev/zero > /var/www/site/queda/0-grande.bin');
    write('queda/0-grande.bin', 'original', 1_500_000_000);
    ui.onProgress = () => {
      ui.onProgress = undefined;
      server.run("pkill -f '^sshd[^ ]*: deploy'", 'root');
    };
    const output = await receive('queda');
    ui.onProgress = undefined;
    expect(output).toContain('The connection was lost');
    expect(read('queda/0-grande.bin')).toBe('original');
    expect(temporaries()).toEqual([]);
  }, 60_000);

  it('com só uma pasta mapeada, baixa a partir da raiz do projeto', async () => {
    publish('so-public/sub/novo.txt', 'n');
    write('.vscode/sftp-file-sync.json', JSON.stringify({
      servers: [{
        name: 'HML', host: '127.0.0.1', port: server.port, username: 'deploy', privateKey: key,
        root: '/var/www', mappings: [{ local: 'public', remote: 'site/so-public' }],
      }],
    }));
    try {
      expect(await receive('')).toContain('1 downloaded');
      expect(read('public/sub/novo.txt')).toBe('n');
    } finally {
      configure('/var/www');
    }
  });

  it('termina em laço remoto e segue depois de uma pasta ilegível', async () => {
    publish('estranho/ok.txt', 'ok');
    server.run('ln -s . /var/www/site/estranho/laco && mkdir -m 000 /var/www/site/estranho/fechada');
    expect(await receive('estranho')).toContain('1 downloaded, 0 identical, 1 error(s)');
  });

  it('avisa quando o item não existe no servidor ou é de outro tipo', async () => {
    write('so-aqui.txt', 'x');
    expect(await receive('so-aqui.txt')).toContain('Does not exist on HML');
    publish('tipo/dentro.txt', 'x');
    write('tipo', 'sou arquivo');
    expect(await receive('tipo')).toContain('folder on one side and a file on the other');
    expect(read('tipo')).toBe('sou arquivo');
  });

  it('Download de… usa o Servidor escolhido e não faz nada se a lista for fechada', async () => {
    publish('escolha.txt', 'e');
    write('escolha.txt', 'antigo', 1_000_000_000);
    const uri = vscode.Uri.file(join(project, 'escolha.txt'));
    ui.pick = undefined;
    await transfer(app, 'download', true, uri);
    expect(read('escolha.txt')).toBe('antigo');
    ui.pick = 'HML';
    await transfer(app, 'download', true, uri);
    expect(read('escolha.txt')).toBe('e');
  });

  it('Comparar abre o diff com o arquivo remoto, ou avisa que ele não existe', async () => {
    ui.diffs = [];
    ui.messages = [];
    await compare(app, vscode.Uri.file(join(project, 'a.txt')));
    expect(ui.messages).toEqual([]);
    expect(ui.diffs.map((d) => d.path)).toEqual(['/HML/var/www/site/a.txt']);
    ui.messages = [];
    write('sem-par.txt', 'x');
    await compare(app, vscode.Uri.file(join(project, 'sem-par.txt')));
    expect(ui.messages.join()).toContain('does not exist on HML');
  });
});

describe('Navegador remoto', () => {
  const at = (path: string) => remoteUri({ folder: project, server: 'HML' }, `/var/www/site/${path}`);
  const entry = (path: string, kind: 'file' | 'directory' = 'file', link = false) => ({
    type: 'entry' as const, folder: project, server: 'HML', path: `/var/www/site/${path}`, kind, link,
  });
  const exists = (path: string) => server.run(`[ -e '/var/www/site/${path}' ] && echo sim || echo nao`);
  const text = (value: string) => new TextEncoder().encode(value);
  const save = (path: string, value: string) =>
    app.remoteFs.writeFile(at(path), text(value), { create: true, overwrite: true });

  beforeAll(() => {
    configure('/var/www');
    app.conflicts.getChildren().forEach((c) => skip(app, c));
    ui.answer = undefined;
    ui.rename = (from, to, options) => app.remoteFs.rename(from as never, to as never, options as never);
    publish('nav/a.txt', 'a');
    publish('nav/alvo/precioso.txt', 'fica');
    server.run('cd /var/www/site/nav && ln -s alvo atalho && ln -s a.txt ligado && ln -s nada quebrado');
    server.run('mkdir -p /var/www/site/nav/apagar/sub && touch /var/www/site/nav/apagar/sub/x && ln -s ../../alvo /var/www/site/nav/apagar/sub/para-o-alvo');
  });

  it('mostra os Servidores como raízes e o conteúdo, pastas primeiro', async () => {
    const [root] = await app.browser.getChildren();
    expect(root).toMatchObject({ type: 'server', server: 'HML', root: '/var/www' });
    const names = (await app.browser.getChildren(entry('nav', 'directory'))).map((n) =>
      n.type === 'entry' ? `${n.path.split('/').pop()}:${n.kind}${n.link ? '@' : ''}` : n.type,
    );
    expect(names).toEqual([
      'alvo:directory', 'apagar:directory', 'atalho:directory@', 'a.txt:file', 'ligado:file@', 'quebrado:other@',
    ]);
  });

  it('põe o Servidor no caminho da URI, sem mudar o caminho remoto', () => {
    expect(at('a.txt').path).toBe('/HML/var/www/site/a.txt');
    expect(remotePath(at('a.txt'))).toBe('/var/www/site/a.txt');
    const odd = remoteUri({ folder: project, server: 'a/b' }, '/');
    expect(odd.path.split('/').filter(Boolean)).toEqual(['a\u2215b']);
    expect(remotePath(odd)).toBe('/');
  });

  it('acima do Servidor, lista só ele', async () => {
    const above = { ...at('a.txt'), path: '/' };
    expect(await app.remoteFs.readDirectory(above as never)).toEqual([['HML', 2]]);
  });

  it('mostra a falha como um item, sem lançar', async () => {
    const [child] = await app.browser.getChildren(entry('nav/nao-existe', 'directory'));
    expect(child.type).toBe('message');
  });

  it('diz o motivo quando não há permissão', async () => {
    server.run('mkdir -m 000 /var/www/site/trancada');
    const [child] = await app.browser.getChildren(entry('trancada', 'directory'));
    expect(child).toEqual({ type: 'message', text: 'Permission denied: /var/www/site/trancada' });
  });

  it('grava os bytes exatos, inclusive um arquivo vazio', async () => {
    await save('nav/a.txt', 'olá\nmundo\n');
    expect(server.run('cat /var/www/site/nav/a.txt')).toBe('olá\nmundo');
    expect(new TextDecoder().decode(await app.remoteFs.readFile(at('nav/a.txt')))).toBe('olá\nmundo\n');
    await save('nav/a.txt', '');
    expect(server.run('stat -c %s /var/www/site/nav/a.txt')).toBe('0');
  });

  it('mantém as permissões, segue a umask em arquivo novo e grava através de link', async () => {
    server.run('chmod 755 /var/www/site/nav/a.txt');
    await save('nav/ligado', 'pelo link');
    expect(server.run('stat -c %a /var/www/site/nav/a.txt')).toBe('755');
    expect(server.run('cat /var/www/site/nav/a.txt')).toBe('pelo link');
    expect(server.run('[ -L /var/www/site/nav/ligado ] && echo link')).toBe('link');
    await save('nav/novo.txt', 'n');
    expect(server.run('stat -c %a /var/www/site/nav/novo.txt')).toBe('644');
  });

  it('respeita create e overwrite', async () => {
    const write = (path: string, create: boolean, overwrite: boolean) =>
      app.remoteFs.writeFile(at(path), text('x'), { create, overwrite });
    await expect(write('nav/novo.txt', true, false)).rejects.toMatchObject({ code: 'FileExists' });
    await expect(write('nav/sem.txt', false, true)).rejects.toMatchObject({ code: 'FileNotFound' });
  });

  it('renomeia, mas nunca por cima de algo', async () => {
    ui.input = 'a.txt';
    ui.messages = [];
    await renameEntry(app, entry('nav/novo.txt'));
    expect(ui.messages.join()).toContain('already exists');
    expect(exists('nav/novo.txt')).toBe('sim');
    ui.input = '../fora';
    ui.messages = [];
    await renameEntry(app, entry('nav/novo.txt'));
    expect(ui.messages.join()).toContain('Invalid name');
    ui.input = 'renomeado.txt';
    await renameEntry(app, entry('nav/novo.txt'));
    expect(exists('nav/renomeado.txt')).toBe('sim');
    expect(exists('nav/novo.txt')).toBe('nao');
    ui.input = undefined;
  });

  it('só apaga depois de confirmar, e recusa com edição não salva', async () => {
    ui.answer = undefined;
    ui.messages = [];
    await deleteEntry(app, entry('nav/renomeado.txt'));
    expect(ui.messages.join()).toContain('from HML?');
    expect(exists('nav/renomeado.txt')).toBe('sim');

    ui.answer = 'Delete';
    ui.documents.push({ isDirty: true, uri: at('nav/apagar/sub/x') });
    ui.messages = [];
    await deleteEntry(app, entry('nav/apagar', 'directory'));
    ui.documents.length = 0;
    expect(ui.messages.join()).toContain('Save or close "x" first');
    expect(exists('nav/apagar/sub/x')).toBe('sim');
  });

  it('apagar um link, ou uma pasta que contém um, não apaga o que ele aponta', async () => {
    ui.answer = 'Delete';
    await deleteEntry(app, entry('nav/atalho', 'directory', true));
    expect(exists('nav/atalho')).toBe('nao');
    await deleteEntry(app, entry('nav/apagar', 'directory'));
    expect(exists('nav/apagar')).toBe('nao');
    expect(server.run('cat /var/www/site/nav/alvo/precioso.txt')).toBe('fica');
    await deleteEntry(app, entry('nav/quebrado', 'file', true));
    expect(server.run('[ -L /var/www/site/nav/quebrado ] && echo sim || echo nao')).toBe('nao');
    ui.answer = undefined;
  });

  it('a edição remota vira Conflito no Upload seguinte', async () => {
    write('nav/editado.txt', 'v1');
    await send('nav/editado.txt');
    await save('nav/editado.txt', 'editado no servidor');
    write('nav/editado.txt', 'v2 local', 2_000_000_000);
    await send('nav/editado.txt', 'a.txt');
    expect(conflicts().map((c) => c.item.localPath)).toContain('nav/editado.txt');
    expect(server.run('cat /var/www/site/nav/editado.txt')).toBe('editado no servidor');
    conflicts().forEach((c) => skip(app, c));
  });

  it('Download pelo Navegador traz para o caminho mapeado', async () => {
    publish('nav/baixar/um.txt', 'um');
    await downloadEntry(app, entry('nav/baixar', 'directory'));
    expect(read('nav/baixar/um.txt')).toBe('um');
  });

  it('salva depois que a conexão cai', async () => {
    server.run("pkill -f '^sshd[^ ]*: deploy'", 'root');
    await new Promise((r) => setTimeout(r, 500));
    await save('nav/depois.txt', 'ok');
    expect(server.run('cat /var/www/site/nav/depois.txt')).toBe('ok');
  });
});
