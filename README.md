# Remote Sync

Extensão do VS Code para transferir arquivos entre o projeto local e servidores remotos via SFTP. Os termos usados aqui estão no `GLOSSARY.md`.

## O que já funciona (etapas 1 e 2)

**Remote Sync: Upload** envia arquivos e pastas (menu do Explorer, do editor ou paleta de comandos) para o Servidor padrão. Só o que difere é enviado, e nada é apagado no Servidor.

Ainda não há: Download, "Upload para…", "Comparar com remoto", Navegador remoto e ProxyJump/ProxyCommand.

## Configuração

`.vscode/remote-sync.json`, versionado no projeto. Se não existir, o primeiro Upload oferece criar.

```jsonc
{
  "exclude": ["*.log"],
  "servers": [
    {
      "name": "homologacao",
      "default": true,
      "sshHost": "alias-do-ssh-config",
      "root": "/var/www",
      "mappings": [{ "local": ".", "remote": "site" }]
    },
    {
      "name": "producao",
      "host": "203.0.113.10",
      "username": "deploy",
      "privateKey": "~/.ssh/id_ed25519",
      "root": "/var/www",
      "mappings": [{ "local": "public", "remote": "html" }]
    }
  ]
}
```

No WSL, a extensão usa o `~/.ssh` e o `ssh-agent` do Linux, não os do Windows.

## Conflitos

Depois de transferir (ou encontrar igual) um arquivo, a extensão guarda o Registro de transferência nesta máquina. Se o arquivo mudar no Servidor desde então, o Upload não o sobrescreve: ele aparece em **Conflitos (Remote Sync)**, no Explorer, para você ver o diff, sobrescrever ou pular. No Upload de um arquivo só, a pergunta aparece na hora.

**Atenção na primeira transferência:** sem Registro, só há Conflito quando o arquivo do Servidor é **mais novo** que o local. Depois de um `git clone` ou `git checkout`, os arquivos locais ficam com a data de agora, então o primeiro Upload **sobrescreve sem avisar** tudo o que for diferente no Servidor.

Detalhes:

- A comparação usa tamanho e data, em segundos; o conteúdo não é comparado.
- Um arquivo apagado no Servidor é recriado pelo Upload.
- Excluídos (`.git`, `.vscode`, `node_modules`, `.DS_Store` e os da configuração) nunca são enviados.

## Desenvolvimento

- `F5` abre uma janela do VS Code com a extensão.
- `npm test`: testes unitários.
- `npm run test:integration`: requer Docker.
- `npm run package`: gera o `.vsix`; instale com `code --install-extension remote-sync-0.2.0.vsix`.
