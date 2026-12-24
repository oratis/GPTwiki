export type TranslationParams = Record<string, string | number>;

/** Put values into every `{name}` of a translation, however often a sentence repeats one. */
export function fillParams(text: string, params: TranslationParams = {}): string {
  return Object.entries(params).reduce((filled, [name, value]) => filled.replaceAll(`{${name}}`, () => String(value)), text);
}
