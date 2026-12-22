# Remote Sync

Extensão do VS Code para transferir arquivos entre o projeto local e servidores remotos via SFTP. Os termos usados aqui estão no `GLOSSARY.md`.

## O que já funciona (etapa 1)

**Remote Sync: Upload** envia um arquivo (menu do Explorer, do editor ou paleta de comandos) para o Servidor padrão.

Ainda não há: Upload de pasta, Registro de transferência, Download, Navegador remoto e ProxyJump/ProxyCommand.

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

## Conflito na etapa 1

Sem Registro de transferência, a extensão só avisa quando o arquivo no Servidor é **mais novo** que o local. Se alguém alterar o arquivo no Servidor e depois você alterar o local, o Upload sobrescreve sem avisar.

## Desenvolvimento

- `F5` abre uma janela do VS Code com a extensão.
- `npm test`: testes unitários.
- `npm run test:integration`: requer Docker.
- `npm run package`: gera o `.vsix`; instale com `code --install-extension remote-sync-0.1.0.vsix`.
