/**
 * Strict JSONC validation and conservative recovery for the config file.
 *
 * This module is service-only in practice, but it lives in `shared` because
 * its types are part of the contract the panel renders. It imports the pure
 * field parsers from `magpie.ts` and never touches Node or the DOM.
 */
// The Node-target bundler selects the package's UMD `main` by default. That
// wrapper passes require as a function argument, leaving ./impl/* unresolved
// in a single-file bundle. Pin the ESM entry so its imports are all bundled.
import {
  applyEdits,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parse,
  parseTree,
  printParseErrorCode,
  type FormattingOptions,
  type Node,
  type ParseError,
} from 'jsonc-parser/lib/esm/main.js';

import {
  DEFAULT_BASE_URL,
  DEFAULT_FONT_SCALE,
  DEFAULT_LANGUAGE,
  DEFAULT_LOW_QUOTA_THRESHOLDS,
  DEFAULT_PROVIDER_ICONS,
  DEFAULT_REFRESH_SECONDS,
  MAX_LOW_QUOTA_PROVIDER_LENGTH,
  MAX_LOW_QUOTA_THRESHOLD,
  MAX_LOW_QUOTA_THRESHOLDS,
  MAX_PROVIDER_ICON_LENGTH,
  MAX_PROVIDER_ICONS,
  MIN_LOW_QUOTA_THRESHOLD,
  fallbackConfig,
  normaliseBaseUrl,
  parseApiKeyEnvValue,
  parseApiKeyValue,
  parseCardOrder,
  parseConfigObject,
  parseFontScaleValue,
  parseLanguageValue,
  parseLowQuotaThresholds,
  parseProviderIcons,
  parseRefreshSecondsValue,
  validateConfigSettingsValues,
  type ConfigErrorCode,
  type ConfigErrorParams,
  type ConfigField,
  type ConfigFieldIssue,
  type ConfigSettingsValues,
  type ServiceConfig,
} from './magpie.ts';

/**
 * Comments are allowed; trailing commas, duplicate top-level keys, and any
 * other malformed token are not. Never trust the parser's returned value
 * without checking `errors`: jsonc-parser is fault tolerant by design.
 */
export const JSONC_PARSE_OPTIONS = {
  allowTrailingComma: false,
  disallowComments: false,
  allowEmptyContent: false,
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A UTF-8 BOM is encoding metadata, not JSONC content. Exactly one BOM is
 * allowed at the absolute start; jsonc-parser treats any BOM as InvalidSymbol,
 * so parsers and offset-based edits work on a BOM-free view. A second BOM or a
 * BOM anywhere else stays in the body and is still a syntax error.
 */
export const splitLeadingBom = (text: string): { body: string; bom: boolean } =>
  text.startsWith('\uFEFF') ? { body: text.slice(1), bom: true } : { body: text, bom: false };

/** One JSONC syntax error with 1-based line and column in the BOM-free body. */
export type ConfigSyntaxError = {
  code: string;
  offset: number;
  length: number;
  line: number;
  column: number;
};

/**
 * Converts a 0-based character offset in a BOM-free document body into
 * 1-based line and column numbers, handling both `\n` and `\r\n` line endings.
 */
export const offsetToLineColumn = (body: string, offset: number): { line: number; column: number } => {
  const limit = Math.max(0, Math.min(offset, body.length));
  let line = 1;
  let column = 1;
  for (let i = 0; i < limit; i += 1) {
    const ch = body.charCodeAt(i);
    if (ch === 13 /* \r */) {
      if (i + 1 < limit && body.charCodeAt(i + 1) === 10 /* \n */) i += 1;
      line += 1;
      column = 1;
    } else if (ch === 10 /* \n */) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
};

export type ConfigDocumentInspection =
  | { state: 'ok'; value: Record<string, unknown>; tree: Node }
  | { state: 'syntax'; errors: string[]; details: ConfigSyntaxError[] }
  | { state: 'duplicate'; keys: string[] }
  | { state: 'non-object' };

const topLevelPropertyCounts = (root: Node): Map<string, number> => {
  const counts = new Map<string, number>();
  if (root.type !== 'object' || !root.children) return counts;
  for (const child of root.children) {
    if (child.type !== 'property') continue;
    const key = child.children?.[0]?.value;
    if (typeof key !== 'string') continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

/**
 * Collects every syntax error instead of accepting the parser's partial
 * value. Duplicate top-level keys are checked separately because JSONC parsers
 * silently choose an order for them.
 */
export const inspectConfigDocument = (text: string): ConfigDocumentInspection => {
  const { body } = splitLeadingBom(text);
  const errors: ParseError[] = [];
  const tree = parseTree(body, errors, JSONC_PARSE_OPTIONS);
  if (errors.length > 0) {
    const details: ConfigSyntaxError[] = errors.map((error) => {
      const { line, column } = offsetToLineColumn(body, error.offset);
      return {
        code: printParseErrorCode(error.error),
        offset: error.offset,
        length: error.length,
        line,
        column,
      };
    });
    const codes = [...new Set(details.map((entry) => entry.code))];
    return { state: 'syntax', errors: codes, details };
  }
  if (!tree || tree.type !== 'object') return { state: 'non-object' };

  const keys = [...topLevelPropertyCounts(tree)]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort();
  if (keys.length > 0) return { state: 'duplicate', keys };

  return { state: 'ok', value: getNodeValue(tree) as Record<string, unknown>, tree };
};

const invalidConfig = (issue: ConfigFieldIssue, message: string): { config: ServiceConfig } => ({
  config: {
    ...fallbackConfig(),
    present: true,
    source: 'file',
    validity: 'invalid',
    issue: {
      kind: issue.kind,
      message,
      ...(issue.code !== undefined ? { code: issue.code } : {}),
      ...(issue.params !== undefined ? { params: issue.params } : {}),
      ...(issue.line !== undefined ? { line: issue.line } : {}),
      ...(issue.column !== undefined ? { column: issue.column } : {}),
    },
    issues: [issue],
  },
});

/**
 * jsonc-parser materialises objects with `{}` and plain assignment, so a
 * `"__proto__"` property is swallowed by the prototype setter. The icon map is
 * the one field where that would silently lose data, so it is rebuilt from the
 * AST with own data properties instead. Comments are skipped, a later duplicate
 * key wins, and no value ever reaches a prototype.
 */
const materialiseIconMap = (node: Node): Record<string, unknown> => {
  const bag: Record<string, unknown> = {};
  if (node.type !== 'object' || !node.children) return bag;
  for (const child of node.children) {
    if (child.type !== 'property') continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== 'string' || !valueNode) continue;
    // Park non-string values as `null`: a later duplicate still replaces an
    // earlier string, and `parseProviderIcons` then drops the entry.
    Object.defineProperty(bag, keyNode.value, {
      value: valueNode.type === 'string' ? valueNode.value : null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return bag;
};

/** The icon mapping from an already-valid root tree, or `null` when absent. */
const providerIconsFromTree = (tree: Node | undefined): Record<string, string> | null => {
  if (!tree || tree.type !== 'object' || !tree.children) return null;
  let valueNode: Node | undefined;
  for (const child of tree.children) {
    if (child.type !== 'property') continue;
    const key = child.children?.[0]?.value;
    if (key === 'providerIcons') valueNode = child.children?.[1];
  }
  if (!valueNode) return null;
  if (valueNode.type !== 'object') return {};
  return parseProviderIcons(materialiseIconMap(valueNode));
};

/**
 * The recovery variant: the property's own source slice must parse with zero
 * errors first, and only then is the object materialised. A truncated or
 * ambiguous slice is never trusted.
 */
const provedProviderIcons = (property: Node, body: string): Record<string, string> | null => {
  const valueNode = property.children?.[1];
  if (!valueNode || valueNode.length <= 0) return null;
  const slice = body.slice(valueNode.offset, valueNode.offset + valueNode.length);
  if (slice.trim() === '') return null;
  const errors: ParseError[] = [];
  parse(slice, errors, JSONC_PARSE_OPTIONS);
  if (errors.length > 0) return null;
  const node = parseTree(slice, [], JSONC_PARSE_OPTIONS);
  if (!node || node.type !== 'object') return null;
  return parseProviderIcons(materialiseIconMap(node));
};

/**
 * Rebuilds a `lowQuotaThresholds` object from the AST with own data properties,
 * so a `"__proto__"` provider key is never swallowed by the prototype setter.
 */
const materialiseThresholdMap = (node: Node): Record<string, unknown> => {
  const bag: Record<string, unknown> = {};
  if (node.type !== 'object' || !node.children) return bag;
  for (const child of node.children) {
    if (child.type !== 'property') continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== 'string' || !valueNode) continue;
    Object.defineProperty(bag, keyNode.value, {
      value: valueNode.type === 'number' && typeof valueNode.value === 'number' ? valueNode.value : null,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return bag;
};

/** The threshold mapping from an already-valid root tree, or `null` when absent. */
const lowQuotaThresholdsFromTree = (tree: Node | undefined): Record<string, number> | null => {
  if (!tree || tree.type !== 'object' || !tree.children) return null;
  let valueNode: Node | undefined;
  for (const child of tree.children) {
    if (child.type !== 'property') continue;
    const key = child.children?.[0]?.value;
    if (key === 'lowQuotaThresholds') valueNode = child.children?.[1];
  }
  if (!valueNode) return null;
  if (valueNode.type !== 'object') return {};
  return parseLowQuotaThresholds(materialiseThresholdMap(valueNode));
};

/** Recovery variant for `lowQuotaThresholds`: only a zero-error object slice is trusted. */
const provedLowQuotaThresholds = (property: Node, body: string): Record<string, number> | null => {
  const valueNode = property.children?.[1];
  if (!valueNode || valueNode.length <= 0) return null;
  const slice = body.slice(valueNode.offset, valueNode.offset + valueNode.length);
  if (slice.trim() === '') return null;
  const errors: ParseError[] = [];
  parse(slice, errors, JSONC_PARSE_OPTIONS);
  if (errors.length > 0) return null;
  const node = parseTree(slice, [], JSONC_PARSE_OPTIONS);
  if (!node || node.type !== 'object') return null;
  return parseLowQuotaThresholds(materialiseThresholdMap(node));
};

/**
 * Parses the config file text. A document-level problem falls back to the
 * loopback default plus a safe issue; field-level lenient problems keep the
 * endpoint and key and are listed in `issues`.
 */
export const parseConfigText = (text: string): { config: ServiceConfig } => {
  const inspection = inspectConfigDocument(text);

  if (inspection.state === 'syntax') {
    const first = inspection.details[0];
    const detail = inspection.errors.length > 0 ? ` (${inspection.errors.join(', ')})` : '';
    const message = `The config file is not valid JSONC${detail}.`;
    return invalidConfig(
      {
        field: 'document',
        kind: 'invalid-json',
        code: 'config.syntax',
        ...(first ? { params: { syntaxError: first.code }, line: first.line, column: first.column } : {}),
        message,
      },
      message,
    );
  }

  if (inspection.state === 'duplicate') {
    const keys = inspection.keys.join(', ');
    const message = `The config file repeats top-level keys: ${keys}.`;
    return invalidConfig(
      {
        field: 'document',
        kind: 'duplicate-key',
        code: 'config.duplicateKey',
        params: { keys },
        message,
      },
      message,
    );
  }

  if (inspection.state === 'non-object') {
    const message = 'The config file must hold a JSON object.';
    return invalidConfig(
      {
        field: 'document',
        kind: 'invalid',
        code: 'config.notObject',
        message,
      },
      message,
    );
  }

  const parsed = parseConfigObject(inspection.value);
  if (!parsed.ok) {
    return invalidConfig(
      {
        field: parsed.field,
        kind: 'invalid',
        code: parsed.code,
        ...(parsed.params ? { params: parsed.params } : {}),
        message: parsed.message,
      },
      parsed.message,
    );
  }

  // Rebuild the map fields from the AST so own `__proto__` provider keys
  // survive as plain-object own data properties.
  const icons = providerIconsFromTree(inspection.tree);
  if (icons !== null) parsed.config.providerIcons = icons;
  const thresholds = lowQuotaThresholdsFromTree(inspection.tree);
  if (thresholds !== null) parsed.config.lowQuotaThresholds = thresholds;

  return { config: parsed.config };
};

export type ConfigRecoveryValues = {
  baseUrl: string;
  apiKey: string | null;
  apiKeyEnv: string | null;
  refreshSeconds: number;
  fontScale: number;
  language: string;
  providerIcons: Record<string, string>;
  lowQuotaThresholds: Record<string, number>;
};

export type ConfigRecoveryResult = {
  values: ConfigRecoveryValues;
  restored: ConfigField[];
  defaulted: ConfigField[];
};

const RECOVERABLE_FIELDS: ConfigField[] = [
  'baseUrl',
  'apiKey',
  'apiKeyEnv',
  'refreshSeconds',
  'fontScale',
  'language',
  'providerIcons',
  'lowQuotaThresholds',
];

const allDefaulted = (): ConfigRecoveryResult => ({
  values: {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: null,
    apiKeyEnv: null,
    refreshSeconds: DEFAULT_REFRESH_SECONDS,
    fontScale: DEFAULT_FONT_SCALE,
    language: DEFAULT_LANGUAGE,
    providerIcons: { ...DEFAULT_PROVIDER_ICONS },
    lowQuotaThresholds: { ...DEFAULT_LOW_QUOTA_THRESHOLDS },
  },
  restored: [],
  defaulted: [...RECOVERABLE_FIELDS],
});

/**
 * Conservative recovery from a damaged document. Only a root-level property
 * whose value slice parses strictly on its own is accepted; a value that needs
 * a guessed quote, bracket, comma, or comment is rejected. A duplicated field
 * uses neither occurrence. `baseUrl` and `apiKey` are restored as a pair: a key
 * without a proven endpoint is never attached to the default endpoint.
 * `providerIcons` is restored only from a proven object, keeping its valid
 * entries; otherwise it falls back to the template default.
 */
export const recoverConfigValues = (text: string): ConfigRecoveryResult => {
  const { body } = splitLeadingBom(text);
  const tree = parseTree(body, [], JSONC_PARSE_OPTIONS);
  if (!tree || tree.type !== 'object') return allDefaulted();

  const properties = new Map<string, Node[]>();
  for (const child of tree.children ?? []) {
    if (child.type !== 'property') continue;
    const key = child.children?.[0]?.value;
    if (typeof key !== 'string') continue;
    const list = properties.get(key) ?? [];
    list.push(child);
    properties.set(key, list);
  }

  const uniqueProperty = (key: string): Node | null => {
    const nodes = properties.get(key);
    return nodes && nodes.length === 1 ? nodes[0] ?? null : null;
  };

  /** The value only when its own source slice is a complete, valid JSONC value. */
  const provableValue = (key: string): unknown => {
    const property = uniqueProperty(key);
    if (!property) return undefined;
    const valueNode = property.children?.[1];
    if (!valueNode || valueNode.length <= 0) return undefined;
    const slice = body.slice(valueNode.offset, valueNode.offset + valueNode.length);
    if (slice.trim() === '') return undefined;
    const errors: ParseError[] = [];
    const value = parse(slice, errors, JSONC_PARSE_OPTIONS);
    return errors.length === 0 ? value : undefined;
  };

  const has = (key: string): boolean => (properties.get(key)?.length ?? 0) > 0;

  const result = allDefaulted();
  const restored = new Set<ConfigField>();
  const defaulted = new Set<ConfigField>();

  // baseUrl + apiKey + apiKeyEnv are one group. Any duplicate in the group defaults all three.
  const groupDuplicated =
    (properties.get('baseUrl')?.length ?? 0) > 1 ||
    (properties.get('apiKey')?.length ?? 0) > 1 ||
    (properties.get('apiKeyEnv')?.length ?? 0) > 1;
  if (groupDuplicated) {
    defaulted.add('baseUrl');
    defaulted.add('apiKey');
    defaulted.add('apiKeyEnv');
  } else {
    const rawBase = provableValue('baseUrl');
    const rawKey = provableValue('apiKey');
    const rawKeyEnv = provableValue('apiKeyEnv');
    const basePresent = has('baseUrl');
    const keyPresent = has('apiKey');
    const keyEnvPresent = has('apiKeyEnv');

    if (basePresent && typeof rawBase === 'string') {
      const endpoint = normaliseBaseUrl(rawBase);
      if (endpoint.ok) {
        result.values.baseUrl = endpoint.baseUrl;
        restored.add('baseUrl');

        if (!keyPresent) {
          defaulted.add('apiKey');
        } else {
          const parsedKey = parseApiKeyValue(rawKey);
          if (parsedKey.ok && parsedKey.value !== null) {
            result.values.apiKey = parsedKey.value;
            restored.add('apiKey');
          } else {
            defaulted.add('apiKey');
          }
        }

        if (!keyEnvPresent) {
          defaulted.add('apiKeyEnv');
        } else {
          const parsedKeyEnv = parseApiKeyEnvValue(rawKeyEnv);
          if (parsedKeyEnv.ok && parsedKeyEnv.value !== null) {
            result.values.apiKeyEnv = parsedKeyEnv.value;
            restored.add('apiKeyEnv');
          } else {
            defaulted.add('apiKeyEnv');
          }
        }
      } else {
        // An unproven endpoint never gets the old key or env var either.
        defaulted.add('baseUrl');
        defaulted.add('apiKey');
        defaulted.add('apiKeyEnv');
      }
    } else {
      // Missing, invalid, or ambiguous endpoint: all three default, even when a key
      // or env var looks readable.
      defaulted.add('baseUrl');
      defaulted.add('apiKey');
      defaulted.add('apiKeyEnv');
    }
  }

  const scalar = <T>(
    key: 'refreshSeconds' | 'fontScale' | 'language',
    parseValue: (value: unknown) => { ok: true; value: T } | { ok: false; message: string },
    accept: (value: T) => boolean,
    assign: (value: T) => void,
  ): void => {
    if (!has(key)) {
      defaulted.add(key);
      return;
    }
    const raw = provableValue(key);
    if (raw === undefined) {
      defaulted.add(key);
      return;
    }
    const parsed = parseValue(raw);
    if (!parsed.ok || !accept(parsed.value)) {
      defaulted.add(key);
      return;
    }
    assign(parsed.value);
    restored.add(key);
  };

  scalar('refreshSeconds', parseRefreshSecondsValue, () => true, (value) => {
    result.values.refreshSeconds = value;
  });
  scalar('fontScale', parseFontScaleValue, () => true, (value) => {
    result.values.fontScale = value;
  });
  scalar(
    'language',
    parseLanguageValue,
    (value) => value === 'auto' || value === 'en' || value === 'zh-CN',
    (value) => {
      result.values.language = value;
    },
  );

  // A provable object keeps its valid entries and drops the rest; a duplicate,
  // an unreadable slice, or a non-object falls back to the template default.
  if (!has('providerIcons')) {
    defaulted.add('providerIcons');
  } else {
    const property = uniqueProperty('providerIcons');
    const proved = property ? provedProviderIcons(property, body) : null;
    if (proved !== null) {
      result.values.providerIcons = proved;
      restored.add('providerIcons');
    } else {
      defaulted.add('providerIcons');
    }
  }

  if (!has('lowQuotaThresholds')) {
    defaulted.add('lowQuotaThresholds');
  } else {
    const property = uniqueProperty('lowQuotaThresholds');
    const proved = property ? provedLowQuotaThresholds(property, body) : null;
    if (proved !== null) {
      result.values.lowQuotaThresholds = proved;
      restored.add('lowQuotaThresholds');
    } else {
      defaulted.add('lowQuotaThresholds');
    }
  }

  result.restored = RECOVERABLE_FIELDS.filter((field) => restored.has(field));
  result.defaulted = RECOVERABLE_FIELDS.filter((field) => defaulted.has(field));
  return result;
};

const applyCardOrderToTree = (
  body: string,
  bom: boolean,
  tree: Node,
  order: string[],
): string | null => {
  if (tree.type !== 'object') return null;

  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = /^([ \t]+)"/m.exec(body);
  const indent = indentMatch?.[1];
  const insertSpaces = indent ? !indent.includes('\t') : true;
  const unit = insertSpaces ? ' '.repeat(indent?.length ?? 2) : '\t';

  const propertyIndent = (node: Node): string => {
    const lineStart = body.lastIndexOf('\n', node.offset - 1) + 1;
    return /^[ \t]*/.exec(body.slice(lineStart, node.offset))?.[0] ?? '';
  };

  const arrayText = (propertyIndentText: string): string => {
    if (order.length === 0) return '[]';
    const childIndent = propertyIndentText + unit;
    const items = order.map((key) => `${childIndent}${JSON.stringify(key)}`).join(`,${eol}`);
    return `[${eol}${items}${eol}${propertyIndentText}]`;
  };

  const valueNode = findNodeAtLocation(tree, ['cardOrder']);
  if (valueNode) {
    const parent = valueNode.parent;
    const indentText = parent && parent.type === 'property' ? propertyIndent(parent) : unit;
    const next =
      body.slice(0, valueNode.offset) +
      arrayText(indentText || unit) +
      body.slice(valueNode.offset + valueNode.length);
    return bom ? `\uFEFF${next}` : next;
  }

  const properties = (tree.children ?? []).filter((child) => child.type === 'property');
  const last = properties[properties.length - 1];
  const indentText = last ? propertyIndent(last) || unit : unit;
  const anchor = last ? last.offset + last.length : tree.offset + 1;
  const prefix = last ? `,${eol}` : eol;
  const tail = body.slice(anchor);
  const tailStartsWithBreak = /^[ \t]*\r?\n/.test(tail);
  const insertion = `${prefix}${indentText}"cardOrder": ${arrayText(indentText)}${tailStartsWithBreak ? '' : eol}`;
  const next = body.slice(0, anchor) + insertion + tail;
  return bom ? `\uFEFF${next}` : next;
};

/**
 * Replaces the value range of the root `cardOrder`, or inserts a missing
 * property after the last property. Only that range is touched: comments,
 * unknown keys, and other formatting stay byte for byte. Comments inside the
 * old array are dropped, as documented in the template.
 */
export const setCardOrderText = (
  text: string,
  order: string[],
  inspection?: ConfigDocumentInspection,
): string | null => {
  const { body, bom } = splitLeadingBom(text);
  const checked = inspection ?? inspectConfigDocument(text);
  if (checked.state !== 'ok') return null;

  return applyCardOrderToTree(body, bom, checked.tree, order);
};

/** The last root-level property with `key`, or `undefined`. */
const findRootProperty = (tree: Node | undefined, key: string): Node | undefined => {
  if (!tree || tree.type !== 'object' || !tree.children) return undefined;
  let found: Node | undefined;
  for (const child of tree.children) {
    if (child.type !== 'property') continue;
    if (child.children?.[0]?.value === key) found = child;
  }
  return found;
};

type ProviderIconsValidation =
  | { ok: true; value: Record<string, string> }
  | { ok: false; message: string; code: ConfigErrorCode; params?: ConfigErrorParams };

/**
 * Strict `providerIcons` validation from a root tree. `parseProviderIcons` is
 * lenient and drops bad entries; a form or raw import that silently loses a
 * mapping would surprise the user, so every bad entry is rejected here.
 * Own names are rebuilt with `defineProperty`, so `__proto__` survives.
 */
const validateProviderIconsNode = (node: Node | undefined): ProviderIconsValidation => {
  if (!node || node.type !== 'object' || !node.children) {
    return { ok: false, code: 'config.providerIcons.notObject', message: 'providerIcons must be a JSON object.' };
  }

  const icons: Record<string, string> = {};
  let count = 0;
  for (const child of node.children) {
    if (child.type !== 'property') continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== 'string') {
      return { ok: false, code: 'config.providerIcons.keyNotString', message: 'providerIcons keys must be strings.' };
    }
    const key = keyNode.value;
    if (key.length === 0 || key.length > MAX_PROVIDER_ICON_LENGTH) {
      return {
        ok: false,
        code: 'config.providerIcons.invalidKey',
        params: { max: MAX_PROVIDER_ICON_LENGTH },
        message: `providerIcons keys must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`,
      };
    }
    if (
      !valueNode ||
      valueNode.type !== 'string' ||
      typeof valueNode.value !== 'string' ||
      valueNode.value.length === 0 ||
      valueNode.value.length > MAX_PROVIDER_ICON_LENGTH
    ) {
      return {
        ok: false,
        code: 'config.providerIcons.invalidValue',
        params: { max: MAX_PROVIDER_ICON_LENGTH },
        message: `providerIcons values must be non-empty strings of at most ${MAX_PROVIDER_ICON_LENGTH} characters.`,
      };
    }
    if (!Object.hasOwn(icons, key)) count += 1;
    Object.defineProperty(icons, key, {
      value: valueNode.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    if (count > MAX_PROVIDER_ICONS) {
      return {
        ok: false,
        code: 'config.providerIcons.tooMany',
        params: { max: MAX_PROVIDER_ICONS },
        message: `providerIcons must have at most ${MAX_PROVIDER_ICONS} entries.`,
      };
    }
  }

  return { ok: true, value: icons };
};

type LowQuotaThresholdsValidation =
  | { ok: true; value: Record<string, number> }
  | { ok: false; message: string; code: ConfigErrorCode; params?: ConfigErrorParams };

/**
 * Strict `lowQuotaThresholds` validation from a root tree. Own names are
 * rebuilt with `defineProperty`, so `__proto__` survives.
 */
const validateLowQuotaThresholdsNode = (node: Node | undefined): LowQuotaThresholdsValidation => {
  if (!node || node.type !== 'object' || !node.children) {
    return {
      ok: false,
      code: 'config.lowQuotaThresholds.notObject',
      message: 'lowQuotaThresholds must be a JSON object.',
    };
  }

  const thresholds: Record<string, number> = {};
  let count = 0;
  for (const child of node.children) {
    if (child.type !== 'property') continue;
    const keyNode = child.children?.[0];
    const valueNode = child.children?.[1];
    if (!keyNode || typeof keyNode.value !== 'string') {
      return {
        ok: false,
        code: 'config.lowQuotaThresholds.keyNotString',
        message: 'lowQuotaThresholds keys must be strings.',
      };
    }
    const key = keyNode.value;
    if (key.length === 0 || key.length > MAX_LOW_QUOTA_PROVIDER_LENGTH) {
      return {
        ok: false,
        code: 'config.lowQuotaThresholds.invalidKey',
        params: { max: MAX_LOW_QUOTA_PROVIDER_LENGTH },
        message: `lowQuotaThresholds keys must be non-empty strings of at most ${MAX_LOW_QUOTA_PROVIDER_LENGTH} characters.`,
      };
    }
    if (
      !valueNode ||
      valueNode.type !== 'number' ||
      typeof valueNode.value !== 'number' ||
      !Number.isFinite(valueNode.value) ||
      valueNode.value < MIN_LOW_QUOTA_THRESHOLD ||
      valueNode.value > MAX_LOW_QUOTA_THRESHOLD
    ) {
      return {
        ok: false,
        code: 'config.lowQuotaThresholds.invalidValue',
        params: { min: MIN_LOW_QUOTA_THRESHOLD, max: MAX_LOW_QUOTA_THRESHOLD },
        message: `lowQuotaThresholds values must be numbers from ${MIN_LOW_QUOTA_THRESHOLD} to ${MAX_LOW_QUOTA_THRESHOLD}.`,
      };
    }
    if (!Object.hasOwn(thresholds, key)) count += 1;
    Object.defineProperty(thresholds, key, {
      value: valueNode.value === 0 ? 0 : valueNode.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    if (count > MAX_LOW_QUOTA_THRESHOLDS) {
      return {
        ok: false,
        code: 'config.lowQuotaThresholds.tooMany',
        params: { max: MAX_LOW_QUOTA_THRESHOLDS },
        message: `lowQuotaThresholds must have at most ${MAX_LOW_QUOTA_THRESHOLDS} entries.`,
      };
    }
  }

  return { ok: true, value: thresholds };
};

/**
 * Writes the six non-order settings in place with `modify`/`applyEdits`, then
 * reuses {@link setCardOrderText} for `cardOrder` so the array keeps exactly
 * the established formatting. Comments outside the replaced values, unknown
 * top-level keys, indentation, the line ending, and a single leading BOM are
 * preserved. Returns `null` for a structurally damaged document.
 */
export const setConfigValuesText = (
  text: string,
  values: ConfigSettingsValues,
  inspection?: ConfigDocumentInspection,
): string | null => {
  const { body, bom } = splitLeadingBom(text);
  const checked = inspection ?? inspectConfigDocument(text);
  if (checked.state !== 'ok') return null;

  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = /^([ \t]+)"/m.exec(body);
  const indent = indentMatch?.[1];
  const insertSpaces = indent ? !indent.includes('\t') : true;
  const formattingOptions: FormattingOptions = {
    insertSpaces,
    tabSize: insertSpaces ? (indent?.length ?? 2) : 2,
    eol,
  };

  const entries: Array<[string, unknown]> = [
    ['baseUrl', values.baseUrl],
    ['apiKey', values.apiKey],
    ['apiKeyEnv', values.apiKeyEnv ?? null],
    ['refreshSeconds', values.refreshSeconds],
    ['fontScale', values.fontScale],
    ['language', values.language],
    // `modify` serialises objects with `Object.keys`, so own `__proto__`
    // names from `validateConfigSettingsValues` survive the round trip.
    ['providerIcons', values.providerIcons],
    ['lowQuotaThresholds', values.lowQuotaThresholds],
  ];

  let edited = body;
  for (const [key, value] of entries) {
    edited = applyEdits(edited, modify(edited, [key], value, { formattingOptions }));
  }

  const editedTree = parseTree(edited, [], JSONC_PARSE_OPTIONS);
  if (!editedTree || editedTree.type !== 'object') return null;
  return applyCardOrderToTree(edited, bom, editedTree, values.cardOrder);
};

/**
 * Best-effort `cardOrder` for the raw report when the rest of the document is
 * damaged. A tolerant parse may still expose the array; anything unreadable
 * becomes `[]`. This never affects what is written back.
 */
export const readCardOrderLenient = (text: string): string[] => {
  const { body } = splitLeadingBom(text);
  const errors: ParseError[] = [];
  const value = parse(body, errors, JSONC_PARSE_OPTIONS);
  if (!isRecord(value)) return [];
  // Own property only: a root-level `__proto__` must not supply an inherited order.
  return parseCardOrder(Object.hasOwn(value, 'cardOrder') ? value.cardOrder : undefined);
};

/**
 * Strict validation for a raw save or paste against an explicit default
 * endpoint. This runs before anything touches the disk, so an invalid
 * `fontScale`, `language`, `cardOrder`, or `providerIcons` is reported to the
 * Settings modal instead of being written.
 *
 * `defaultBaseUrl` is a parameter rather than `DEFAULT_BASE_URL` so the panel
 * can validate its raw editor with this function without dragging the literal
 * endpoint into `panel/main.js`, which must never carry a network address.
 *
 * Every root field is read through `Object.hasOwn`: jsonc-parser materialises
 * an object with `obj[key] = value`, so a root-level `"__proto__"` replaces the
 * object's prototype and an inherited `baseUrl` or `apiKey` would otherwise be
 * accepted as configuration.
 */
export type RawConfigValidationResult =
  | { ok: true; values: ConfigSettingsValues }
  | {
      ok: false;
      message: string;
      code?: ConfigErrorCode;
      params?: ConfigErrorParams;
      line?: number;
      column?: number;
    };

export const validateRawConfigDocument = (
  text: string,
  defaultBaseUrl: string,
): RawConfigValidationResult => {
  const inspection = inspectConfigDocument(text);

  if (inspection.state === 'syntax') {
    const first = inspection.details[0];
    const detail = inspection.errors.length > 0 ? ` (${inspection.errors.join(', ')})` : '';
    return {
      ok: false,
      code: 'config.syntax',
      ...(first ? { params: { syntaxError: first.code }, line: first.line, column: first.column } : {}),
      message: `The config file is not valid JSONC${detail}.`,
    };
  }
  if (inspection.state === 'duplicate') {
    const keys = inspection.keys.join(', ');
    return {
      ok: false,
      code: 'config.duplicateKey',
      params: { keys },
      message: `The config file repeats top-level keys: ${keys}.`,
    };
  }
  if (inspection.state === 'non-object') {
    return { ok: false, code: 'config.notObject', message: 'The config file must hold a JSON object.' };
  }

  const raw = inspection.value;
  /** An own root property's value, or the caller's default when it is absent. */
  const ownOrDefault = (key: string, fallback: unknown): unknown =>
    Object.hasOwn(raw, key) ? raw[key] : fallback;

  const validated = validateConfigSettingsValues({
    baseUrl: ownOrDefault('baseUrl', defaultBaseUrl),
    apiKey: ownOrDefault('apiKey', null),
    apiKeyEnv: ownOrDefault('apiKeyEnv', null),
    refreshSeconds: ownOrDefault('refreshSeconds', DEFAULT_REFRESH_SECONDS),
    fontScale: ownOrDefault('fontScale', DEFAULT_FONT_SCALE),
    cardOrder: ownOrDefault('cardOrder', []),
    language: ownOrDefault('language', DEFAULT_LANGUAGE),
    providerIcons: ownOrDefault('providerIcons', {}),
    lowQuotaThresholds: ownOrDefault('lowQuotaThresholds', {}),
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: validated.code,
      ...(validated.params ? { params: validated.params } : {}),
      message: validated.message,
    };
  }

  // Validate and rebuild map fields from the AST so own `__proto__` provider
  // keys survive as plain-object own data properties.
  let providerIcons = validated.value.providerIcons;
  const property = findRootProperty(inspection.tree, 'providerIcons');
  if (property) {
    const strict = validateProviderIconsNode(property.children?.[1]);
    if (!strict.ok) {
      return {
        ok: false,
        code: strict.code,
        ...(strict.params ? { params: strict.params } : {}),
        message: strict.message,
      };
    }
    providerIcons = strict.value;
  }

  let lowQuotaThresholds = validated.value.lowQuotaThresholds;
  const thresholdProperty = findRootProperty(inspection.tree, 'lowQuotaThresholds');
  if (thresholdProperty) {
    const strict = validateLowQuotaThresholdsNode(thresholdProperty.children?.[1]);
    if (!strict.ok) {
      return {
        ok: false,
        code: strict.code,
        ...(strict.params ? { params: strict.params } : {}),
        message: strict.message,
      };
    }
    lowQuotaThresholds = strict.value;
  }

  return { ok: true, values: { ...validated.value, providerIcons, lowQuotaThresholds } };
};

/** The service's strict raw check, against the loopback default endpoint. */
export const validateRawConfigText = (text: string): RawConfigValidationResult =>
  validateRawConfigDocument(text, DEFAULT_BASE_URL);
