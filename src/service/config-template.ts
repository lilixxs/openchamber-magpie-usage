/**
 * The one canonical config template. It is used for a new file, for the
 * panel's explicit create button, and for rebuilding a structurally damaged
 * file. Existing valid files are never rewritten into this shape.
 */
import type { ConfigRecoveryResult } from '../shared/config-document.ts';
import {
  DEFAULT_LOW_QUOTA_THRESHOLD,
  DEFAULT_LOW_QUOTA_THRESHOLDS,
  DEFAULT_PROVIDER_ICONS,
  type ConfigRecovery,
} from '../shared/magpie.ts';

export type TemplateValues = {
  baseUrl: string;
  apiKey: string | null;
  apiKeyEnv?: string | null;
  refreshSeconds: number;
  fontScale: number;
  language: string;
  providerIcons: Record<string, string>;
  lowQuotaThresholds: Record<string, number>;
};

export const TEMPLATE_DEFAULTS: TemplateValues = {
  baseUrl: 'http://127.0.0.1:3425',
  apiKey: null,
  apiKeyEnv: null,
  refreshSeconds: 60,
  fontScale: 100,
  language: 'auto',
  providerIcons: { ...DEFAULT_PROVIDER_ICONS },
  lowQuotaThresholds: { ...DEFAULT_LOW_QUOTA_THRESHOLDS },
};

const orderBlock = (order: string[]): string =>
  JSON.stringify(order, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join('\n');

/**
 * Active settings plus fixed bilingual comments. Examples are comments,
 * so a fictional key, env name, or order can never become an active value.
 */
export const renderConfigTemplate = (
  order: string[] = [],
  values: TemplateValues = TEMPLATE_DEFAULTS,
): string => {
  const key = values.apiKey === null ? 'null' : JSON.stringify(values.apiKey);
  const keyEnv =
    values.apiKeyEnv === undefined || values.apiKeyEnv === null
      ? 'null'
      : JSON.stringify(values.apiKeyEnv);
  return [
    '{',
    '  // baseUrl: absolute http(s) URL of the magpie gateway. Plain http is accepted only for a loopback host.',
    '  // baseUrl：magpie 网关的绝对 http(s) URL；仅环回地址允许使用明文 http。',
    `  "baseUrl": ${JSON.stringify(values.baseUrl)},`,
    '',
    '  // apiKey: the gateway key. Sent to the gateway only by the local service; editable in the panel Settings dialog.',
    '  // apiKey：网关密钥。仅由本地服务发往网关，可在面板设置弹窗中查看与编辑。',
    '  // Example / 示例: "apiKey": "replace-with-your-gateway-key"',
    `  "apiKey": ${key},`,
    '',
    '  // apiKeyEnv: environment variable name holding the gateway key. Checked first; falls back to apiKey when unset or empty.',
    '  // apiKeyEnv：存放网关密钥的环境变量名。优先读取；当环境变量未设置或为空时，自动回退使用 apiKey。',
    '  // Example / 示例: "apiKeyEnv": "MAGPIE_API_KEY"',
    `  "apiKeyEnv": ${keyEnv},`,
    '',
    '  // refreshSeconds: integer from 5 to 3600.',
    '  // refreshSeconds：5 到 3600 的整数。',
    `  "refreshSeconds": ${values.refreshSeconds},`,
    '',
    "  // fontScale: integer from 50 to 200, the panel's type scale in percent.",
    '  // fontScale：50 到 200 的整数，面板字号百分比。',
    `  "fontScale": ${values.fontScale},`,
    '',
    "  // cardOrder is managed by the panel's drag and keyboard reordering. The whole array",
    '  // is replaced on save, so comments inside the array may be dropped.',
    '  // cardOrder 由面板拖拽与键盘排序管理；保存时整个数组会被替换，数组内注释可能丢失。',
    `  "cardOrder": ${orderBlock(order)},`,
    '',
    '  // language: "auto", "en", or "zh-CN".',
    '  // language："auto"、"en" 或 "zh-CN"。',
    `  "language": ${JSON.stringify(values.language)},`,
    '',
    '  // providerIcons: map a provider (the last segment of its name) to a bundled icon name.',
    '  // Unknown names are silently ignored; the normal generated, file-name, or generic fallback still applies.',
    '  // providerIcons：把供应商（取名称末段）映射到面板内置的图标名；未知名称会被静默忽略，仍按既有的生成图标、文件名、通用图标顺序回退。',
    '  // At most 200 entries; each key and each value is at most 80 characters.',
    '  // 最多 200 项；每个键与值各不超过 80 个字符。',
    `  "providerIcons": ${JSON.stringify(values.providerIcons)},`,
    '',
    `  // lowQuotaThresholds: map a provider (the last segment of its name) to a low-quota warning threshold in percent (0 to 100).`,
    `  // Providers not listed here use the default ${DEFAULT_LOW_QUOTA_THRESHOLD}% threshold.`,
    `  // lowQuotaThresholds：按供应商（取名称末段）设置低配额预警阈值（剩余配额百分比，0 到 100）；未单独配置时使用默认 ${DEFAULT_LOW_QUOTA_THRESHOLD}%。`,
    '  // Example / 示例: "lowQuotaThresholds": { "claude": 15, "codex": 10 }',
    '  // At most 200 entries; each key is at most 80 characters.',
    '  // 最多 200 项；每个键不超过 80 个字符。',
    `  "lowQuotaThresholds": ${JSON.stringify(values.lowQuotaThresholds)}`,
    '}',
    '',
  ].join('\n');
};

const MAX_COMMENT_REDACTION_DEPTH = 16;

const isTriviaWhitespace = (code: number): boolean =>
  code === 0x20 ||
  code === 0x09 ||
  code === 0x0d ||
  code === 0x0a ||
  code === 0x0b ||
  code === 0x0c ||
  code === 0xa0 ||
  code === 0xfeff;

const hexDigitValue = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
};

/**
 * Scans a double- or single-quoted string starting at `start` (the opening
 * quote). Respects backslash escapes without crossing line breaks; an unclosed
 * string stops before `\r`, `\n`, or EOF.
 */
const scanStringLiteral = (
  text: string,
  start: number,
  quote: string,
): { end: number; closed: boolean } => {
  let i = start + 1;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 < len && text[i + 1] !== '\r' && text[i + 1] !== '\n') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === quote) {
      return { end: i + 1, closed: true };
    }
    if (ch === '\r' || ch === '\n') {
      return { end: i, closed: false };
    }
    i += 1;
  }
  return { end: len, closed: false };
};

/**
 * Decodes the inner slice of a quoted property key according to JSON string
 * escape rules (plus `\'` for single-quoted keys). Returns `null` on invalid
 * escape sequences without throwing.
 */
const decodeQuotedKey = (
  text: string,
  contentStart: number,
  contentEnd: number,
  quote: string,
): string | null => {
  if (text.indexOf('\\', contentStart) === -1 || text.indexOf('\\', contentStart) >= contentEnd) {
    return text.slice(contentStart, contentEnd);
  }
  let result = '';
  let segmentStart = contentStart;
  let i = contentStart;
  while (i < contentEnd) {
    if (text[i] !== '\\') {
      i += 1;
      continue;
    }
    result += text.slice(segmentStart, i);
    i += 1;
    if (i >= contentEnd) return null;
    const esc = text[i];
    i += 1;
    switch (esc) {
      case '"':
        result += '"';
        break;
      case '\\':
        result += '\\';
        break;
      case '/':
        result += '/';
        break;
      case 'b':
        result += '\b';
        break;
      case 'f':
        result += '\f';
        break;
      case 'n':
        result += '\n';
        break;
      case 'r':
        result += '\r';
        break;
      case 't':
        result += '\t';
        break;
      case "'":
        if (quote !== "'") return null;
        result += "'";
        break;
      case 'u': {
        if (i + 4 > contentEnd) return null;
        let codeUnit = 0;
        for (let d = 0; d < 4; d += 1) {
          const digit = hexDigitValue(text.charCodeAt(i + d));
          if (digit < 0) return null;
          codeUnit = (codeUnit << 4) | digit;
        }
        result += String.fromCharCode(codeUnit);
        i += 4;
        break;
      }
      default:
        return null;
    }
    segmentStart = i;
  }
  result += text.slice(segmentStart, contentEnd);
  return result;
};

/** Advances past JSONC whitespace, line comments, and block comments. */
const skipTrivia = (text: string, start: number): number => {
  let i = start;
  const len = text.length;
  while (i < len) {
    if (isTriviaWhitespace(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    if (text[i] === '/' && i + 1 < len) {
      const next = text[i + 1];
      if (next === '/') {
        i += 2;
        while (i < len && text[i] !== '\r' && text[i] !== '\n') i += 1;
        continue;
      }
      if (next === '*') {
        const close = text.indexOf('*/', i + 2);
        i = close === -1 ? len : close + 2;
        continue;
      }
    }
    break;
  }
  return i;
};

const redactText = (text: string, depth: number): string => {
  const len = text.length;
  const parts: string[] = [];
  let pos = 0;
  let plainStart = 0;

  const flushPlain = (end: number): void => {
    if (end > plainStart) parts.push(text.slice(plainStart, end));
  };

  while (pos < len) {
    const ch = text[pos];

    // Comments: recursively redact their inner text so previously commented
    // rebuild lines and commented-out credentials are also sanitized.
    if (ch === '/' && pos + 1 < len) {
      const next = text[pos + 1];
      if (next === '/') {
        flushPlain(pos);
        let lineEnd = pos + 2;
        while (lineEnd < len && text[lineEnd] !== '\r' && text[lineEnd] !== '\n') lineEnd += 1;
        // Strip repeated leading `//` prefixes iteratively so arbitrarily deep
        // multi-rebuild comment chains never exhaust the call stack.
        let bodyStart = pos + 2;
        while (bodyStart < lineEnd) {
          let probe = bodyStart;
          while (probe < lineEnd && (text[probe] === ' ' || text[probe] === '\t')) probe += 1;
          if (probe + 1 < lineEnd && text[probe] === '/' && text[probe + 1] === '/') {
            bodyStart = probe + 2;
          } else {
            break;
          }
        }
        parts.push(text.slice(pos, bodyStart));
        const body = text.slice(bodyStart, lineEnd);
        parts.push(depth < MAX_COMMENT_REDACTION_DEPTH ? redactText(body, depth + 1) : body);
        pos = lineEnd;
        plainStart = pos;
        continue;
      }
      if (next === '*') {
        flushPlain(pos);
        const close = text.indexOf('*/', pos + 2);
        const innerEnd = close === -1 ? len : close;
        const inner = text.slice(pos + 2, innerEnd);
        parts.push('/*');
        parts.push(depth < MAX_COMMENT_REDACTION_DEPTH ? redactText(inner, depth + 1) : inner);
        if (close !== -1) {
          parts.push('*/');
          pos = close + 2;
        } else {
          pos = len;
        }
        plainStart = pos;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      const keyToken = scanStringLiteral(text, pos, ch);
      if (keyToken.closed) {
        const decodedKey = decodeQuotedKey(text, pos + 1, keyToken.end - 1, ch);
        if (decodedKey === 'apiKey') {
          const colonPos = skipTrivia(text, keyToken.end);
          if (colonPos < len && text[colonPos] === ':') {
            const valueStart = skipTrivia(text, colonPos + 1);
            if (valueStart < len && (text[valueStart] === '"' || text[valueStart] === "'")) {
              const valueQuote = text[valueStart];
              const valueToken = scanStringLiteral(text, valueStart, valueQuote);
              flushPlain(keyToken.end);
              const gap = text.slice(keyToken.end, valueStart);
              parts.push(depth < MAX_COMMENT_REDACTION_DEPTH ? redactText(gap, depth + 1) : gap);
              parts.push(`${valueQuote}[REDACTED]${valueQuote}`);
              pos = valueToken.end;
              plainStart = pos;
              continue;
            }
          }
        }
      }
      pos = keyToken.end;
      continue;
    }

    pos += 1;
  }

  flushPlain(len);
  return parts.join('');
};

/**
 * Redacts plaintext string values of `apiKey` properties before appending old
 * config text as comments during a structural rebuild. Decodes JSON/JSONC
 * string escapes in property keys (such as `\u0061piKey`), and covers complete
 * strings, escaped quotes, truncated strings at EOL/EOF, duplicates, nested
 * keys, and previously commented rebuild lines, while leaving `null` and
 * `apiKeyEnv` intact.
 */
export const redactApiKeysInText = (text: string): string => redactText(text, 0);

/**
 * Every line of the old text becomes a line comment. Line comments are used
 * instead of a block comment because the old text may itself contain a block
 * comment terminator.
 */
export const commentPreviousText = (text: string): string => {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => (line === '' ? '//' : `// ${line}`)).join('\n');
};

/**
 * A rebuilt file starts with the full template and the submitted order, then
 * keeps the previous text as comments with plaintext `apiKey` values redacted.
 * No separate `.bak` file is created.
 */
export const renderRebuiltConfig = (
  previousText: string,
  order: string[],
  values: TemplateValues,
  at: string,
): string => {
  const active = renderConfigTemplate(order, values);
  const marker = [
    '// --- Previous config text, kept as comments (apiKey redacted) / 旧配置原文（保留为注释，apiKey 已脱敏）---',
    `// Rebuilt on ${at} after a syntax, duplicate-key, or root-shape error.`,
    `// 因语法、重复键或根结构错误，已于 ${at} 重建。`,
    '// The active settings above are the template defaults plus any field that could be',
    '// proved complete in the old text; everything else fell back to its default.',
    '// 上方生效值是模板默认值加上旧文中可证明完整的字段；其余字段已回退默认。',
    '',
  ].join('\n');

  return `${active}\n${marker}${commentPreviousText(redactApiKeysInText(previousText))}\n`;
};

/** Builds the safe report kept in service memory. It never contains the text or key. */
export const recoveryReport = (
  at: string,
  recovered: ConfigRecoveryResult,
): ConfigRecovery => ({
  at,
  restored: recovered.restored,
  defaulted: recovered.defaulted,
  previousText: 'appended-comments',
});
