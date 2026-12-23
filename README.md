# Remote Sync

Extensão do VS Code para transferir arquivos entre o projeto local e servidores remotos via SFTP. Os termos usados aqui estão no `GLOSSARY.md`.

## O que já funciona (etapas 1 a 3)

No menu do Explorer, do editor ou na paleta de comandos:

- **Remote Sync: Upload** e **Download**: transferem arquivos, pastas e várias seleções, com o Servidor padrão.
- **Upload para…** e **Download de…**: o mesmo, escolhendo o Servidor.
- **Comparar com remoto**: diff entre um arquivo e o do Servidor padrão.

Só o que difere é transferido, e nada é apagado no destino.

Ainda não há: Navegador remoto e ProxyJump/ProxyCommand.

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

Depois de transferir (ou encontrar igual) um arquivo, a extensão guarda o Registro de transferência nesta máquina. Se o **destino** mudar desde então (o Servidor no Upload, o seu arquivo no Download), ele não é sobrescrito: aparece em **Conflitos (Remote Sync)**, no Explorer, para você ver o diff, sobrescrever ou pular. Na transferência de um arquivo só, a pergunta aparece na hora. No Download, o que está aberto e não salvo é salvo antes, e conta como mudança sua.

**Atenção na primeira transferência:** sem Registro, só há Conflito quando o destino é **mais novo** que a origem.

- No Upload: depois de um `git clone` ou `checkout`, seus arquivos têm a data de agora, e **sobrescrevem sem avisar** tudo o que for diferente no Servidor.
- No Download: um arquivo local diferente e mais antigo que o do Servidor é **sobrescrito sem avisar**. Faça commit antes.

Detalhes:

- A comparação usa tamanho e data, em segundos; o conteúdo não é comparado.
- Um arquivo apagado no destino é recriado.
- Excluídos (`.git`, `.vscode`, `node_modules`, `.DS_Store` e os da configuração) nunca são transferidos. O `.env` **não** está nessa lista: se cada ambiente tem o seu, coloque-o em `exclude`.

## Desenvolvimento

- `F5` abre uma janela do VS Code com a extensão.
- `npm test`: testes unitários.
- `npm run test:integration`: requer Docker.
- `npm run package`: gera o `.vsix`; instale com `code --install-extension remote-sync-0.3.0.vsix`.
