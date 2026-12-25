# Desenvolvimento

Os termos usados no código estão no `GLOSSARY.md`.

- `F5` abre uma janela do VS Code com a extensão.
- `npm test`: testes unitários.
- `npm run test:integration`: requer Docker.
- `npm run package`: gera o `.vsix`, que se instala com `code --install-extension`.

## Tradução

O inglês é o texto original, no código (`t('…')`) e em `package.nls.json`. O português fica em `l10n/bundle.l10n.pt-br.json` e `package.nls.pt-br.json`; os testes unitários conferem se estão completos.
