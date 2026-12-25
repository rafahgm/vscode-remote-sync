# Desenvolvimento

Os termos usados no código estão no `GLOSSARY.md`.

- `F5` abre uma janela do VS Code com a extensão.
- `npm test`: testes unitários.
- `npm run test:integration`: requer Docker.
- `npm run package`: gera o `.vsix`, que se instala com `code --install-extension`.

## Tradução

O inglês é o texto original, no código (`t('…')`) e em `package.nls.json`. O português fica em `l10n/bundle.l10n.pt-br.json` e `package.nls.pt-br.json`; os testes unitários conferem se estão completos.

## Publicar uma versão

O workflow `.github/workflows/publish.yml` testa, empacota, publica no Marketplace e cria o release no GitHub quando chega uma tag `vX.Y.Z`.

```bash
npm run release              # versiona, escreve o CHANGELOG, faz o commit e cria a tag
git push --follow-tags origin main   # publica
```

A versão e o CHANGELOG saem das mensagens de commit ([Conventional Commits](https://www.conventionalcommits.org/)) desde a última tag:

| Commit | Antes da 1.0.0 | A partir da 1.0.0 |
| --- | --- | --- |
| `fix:`, `perf:` | patch | patch |
| `feat:` | patch | minor |
| `feat!:` ou `BREAKING CHANGE:` | minor | major |

Os demais tipos (`docs`, `ci`, `chore`…) não entram no CHANGELOG e sozinhos não geram release. O CHANGELOG é público e em inglês: escreva em inglês o assunto dos commits que entram nele.

`npm run release -- --dry-run` mostra o resultado sem alterar nada; `-- --release-as 1.0.0` força uma versão.

Um número de versão publicado não pode ser reutilizado. Para só testar e empacotar, rode o workflow manualmente na aba Actions.

A autenticação é por Trusted Publishing: não há token guardado. A política fica no publisher, em marketplace.visualstudio.com/manage.
