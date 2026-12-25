type Translate = (message: string, ...args: (string | number)[]) => string;

/** Sem tradutor, devolve o texto em inglês: os módulos que não usam o VS Code também traduzem. */
let translate: Translate = (message, ...args) =>
  message.replace(/\{(\d+)\}/g, (placeholder, index) => String(args[Number(index)] ?? placeholder));

export const t: Translate = (message, ...args) => translate(message, ...args);

export function setTranslator(translator: Translate): void {
  translate = translator;
}
