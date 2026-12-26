/** Pure translation helpers. No DOM and no fetch, so tests can run them directly. */
export type Messages = Record<string, string>;

export type MessageVars = Record<string, string | number>;

export type Translator = (key: string, vars?: MessageVars) => string;

export type CreateTranslatorOptions = {
  messages: Messages;
  /** English messages; consulted when the active language lacks a key. */
  fallback: Messages;
  /** BCP 47 tag the plural rules use. */
  locale: string;
};

/** Replaces `{name}`; a placeholder without a value is left as written. */
export const interpolate = (template: string, vars?: MessageVars): string => {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
};

const PLURAL_RULES_CACHE_LIMIT = 32;
const pluralRulesCache = new Map<string, Intl.PluralRules | null>();

const pluralRules = (locale: string): Intl.PluralRules | null => {
  if (pluralRulesCache.has(locale)) {
    return pluralRulesCache.get(locale) ?? null;
  }
  let rules: Intl.PluralRules | null;
  try {
    rules = new Intl.PluralRules(locale);
  } catch {
    // An unsupported tag must not break rendering; `other` is the CLDR catch-all.
    rules = null;
  }
  if (pluralRulesCache.size >= PLURAL_RULES_CACHE_LIMIT) {
    const oldest = pluralRulesCache.keys().next().value;
    if (oldest !== undefined) pluralRulesCache.delete(oldest);
  }
  pluralRulesCache.set(locale, rules);
  return rules;
};

const pluralCategory = (locale: string, count: number): string => {
  const rules = pluralRules(locale);
  return rules ? rules.select(count) : 'other';
};

/**
 * Looks up `key`, then `key.<pluralCategory>` when `count` is a number, then
 * `key.other`, then the same chain in `fallback`, and finally returns the key.
 */
export const createTranslator = ({ messages, fallback, locale }: CreateTranslatorOptions): Translator => {
  return (key, vars) => {
    const count = vars?.count;
    const category = typeof count === 'number' ? pluralCategory(locale, count) : null;
    const candidates = category === null ? [key] : [key, `${key}.${category}`, `${key}.other`];
    for (const source of [messages, fallback]) {
      for (const candidate of candidates) {
        const template = source[candidate];
        if (template !== undefined) return interpolate(template, vars);
      }
    }
    return key;
  };
};
