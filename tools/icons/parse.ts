/**
 * Parsers for the upstream magpie sources the icon sync reads.
 *
 * The sources are Go, so the extraction is deliberately lexical: comments and
 * strings are tokenised, then composite-literal fields are read at one brace
 * level. That is enough for `PresetDef{ID, Icon}`, `Agent{ID, Icon}`,
 * `googleApp{agent, icon}`, `accountCard`'s `case "id": ... cardFace{...}`, and
 * the `movedCards` map of built-in provider faces. Nested literals
 * (`Region{ID: ...}`) are skipped rather than mistaken for the outer preset.
 *
 * One source is JavaScript: `internal/gui/assets/providericons.js` lists the
 * marks a self-hosted channel may pick from (`MORE_ICONS`). That array is read
 * by a quote/comment-aware scanner, not by the Go tokenizer.
 */

export type IconPair = {
  id: string;
  icon: string;
};

export type IconMergeInput = {
  /** `PresetDef` entries from provider/presets.go. */
  presets: readonly IconPair[];
  /** `Agent` entries from agent/*.go. */
  agents: readonly IconPair[];
  /** Google app descriptors (`agent: "x", icon: "y"`) from provider/*.go. */
  googleApps: readonly IconPair[];
  /** `accountCard` faces from provider/*.go. */
  accountCards: readonly IconPair[];
  /**
   * `movedCards` entries from provider/plugin_usage.go. Optional so callers
   * written before the parser existed keep their exact `counts` shape.
   */
  movedCards?: readonly IconPair[];
  /** Provider ids a market plugin signs in to, with the plugin's icon. */
  market: readonly IconPair[];
  /**
   * Declarative fallback overrides for verified indirect upstream agents.
   * Merged last so any parsed upstream source wins. Optional so callers
   * written before overrides existed keep their exact `counts` shape.
   */
  overrides?: readonly IconPair[];
};

export type IconConflict = {
  id: string;
  kept: string;
  discarded: string;
  source: string;
};

export type MergedIcons = {
  icons: Record<string, string>;
  conflicts: IconConflict[];
  counts: {
    presets: number;
    agents: number;
    googleApps: number;
    accountCards: number;
    /** Present only when `movedCards` was supplied. */
    movedCards?: number;
    market: number;
    /** Present only when `overrides` was supplied. */
    overrides?: number;
  };
};

type Token =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: string }
  | { kind: 'punct'; value: string };

const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);

/** Decode the escapes Go permits in an interpreted string literal. */
export const unquoteGoString = (raw: string): string => {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) return out;
    i += 1;
    switch (next) {
      case 'a':
        out += '\u0007';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'v':
        out += '\v';
        break;
      case '\\':
        out += '\\';
        break;
      case '"':
        out += '"';
        break;
      case "'":
        out += "'";
        break;
      case 'x': {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
        } else {
          out += 'x';
        }
        break;
      }
      case 'u':
      case 'U': {
        const width = next === 'u' ? 4 : 8;
        const hex = raw.slice(i + 1, i + 1 + width);
        if (new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) {
          const code = Number.parseInt(hex, 16);
          out += String.fromCodePoint(code);
          i += width;
        } else {
          out += next;
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
};

/**
 * Split Go text into identifiers, decoded string literals, and the punctuation
 * the literal parsers need. Comments, rune literals, and raw strings are
 * consumed without leaking their contents into the token stream.
 */
export const tokenizeGo = (source: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let raw = '';
      while (j < source.length) {
        const c = source[j]!;
        if (c === '\\') {
          raw += c;
          if (j + 1 < source.length) raw += source[j + 1]!;
          j += 2;
          continue;
        }
        if (c === '"') {
          j += 1;
          break;
        }
        raw += c;
        j += 1;
      }
      tokens.push({ kind: 'string', value: unquoteGoString(raw) });
      i = j;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let raw = '';
      while (j < source.length && source[j] !== '`') {
        raw += source[j]!;
        j += 1;
      }
      tokens.push({ kind: 'string', value: raw });
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      // A rune literal is irrelevant to these parsers.
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === "'") {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < source.length && isIdentPart(source[j]!)) j += 1;
      tokens.push({ kind: 'ident', value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[0-9A-Za-z._]/.test(source[j]!)) j += 1;
      tokens.push({ kind: 'number', value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (source.slice(i, i + 2) === ':=') {
      tokens.push({ kind: 'punct', value: ':=' });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }
  return tokens;
};

const isOpen = (token: Token | undefined): boolean =>
  token?.kind === 'punct' && (token.value === '{' || token.value === '[' || token.value === '(');

const isClose = (token: Token | undefined): boolean =>
  token?.kind === 'punct' && (token.value === '}' || token.value === ']' || token.value === ')');

/**
 * Read the immediate keyed string fields of the composite literal whose `{` is
 * at `open`. Nested literals are skipped; `ID` in a `Regions` element therefore
 * cannot shadow the outer preset's `ID`.
 */
type FieldValue =
  | {
      value: string;
      kind: 'string' | 'ident' | 'number';
    }
  | {
      kind: 'selector';
      object: string;
      field: string;
    };

const readObject = (
  tokens: readonly Token[],
  open: number,
): { fields: Map<string, FieldValue>; end: number } => {
  const fields = new Map<string, FieldValue>();
  let depth = 0;
  let i = open + 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (isOpen(token)) {
      depth += 1;
      i += 1;
      continue;
    }
    if (isClose(token)) {
      if (depth === 0 && token.value === '}') return { fields, end: i };
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && token.kind === 'ident' && tokens[i + 1]?.value === ':') {
      const key = token.value;
      const value = tokens[i + 2];
      if (
        value?.kind === 'ident' &&
        tokens[i + 3]?.kind === 'punct' &&
        tokens[i + 3]?.value === '.' &&
        tokens[i + 4]?.kind === 'ident'
      ) {
        const after = tokens[i + 5];
        if (after?.kind === 'punct' && (after.value === ',' || after.value === '}')) {
          if (!fields.has(key)) {
            fields.set(key, {
              kind: 'selector',
              object: value.value,
              field: tokens[i + 4]!.value,
            });
          }
          i += 5;
        } else {
          // A method call or compound expression like `d.id("alma")`: skip the
          // field key/colon and let the loop balance any nested delimiters.
          i += 2;
        }
      } else if (value && (value.kind === 'string' || value.kind === 'ident' || value.kind === 'number')) {
        const after = tokens[i + 3];
        if (after?.kind === 'punct' && (after.value === ',' || after.value === '}')) {
          if (!fields.has(key)) fields.set(key, { value: value.value, kind: value.kind });
          i += 3;
        } else {
          // A function call or compound expression like `"hermes#" + name` or
          // `agentKey("alma")`: skip the field key/colon and let the loop
          // balance any nested delimiters.
          i += 2;
        }
      } else {
        // The value is a nested literal: let the loop below see its opening
        // token so depth stays balanced. Skipping it here would make every
        // later `}` look like a closer one level too shallow.
        i += 2;
      }
      continue;
    }
    i += 1;
  }
  return { fields, end: i };
};

const resolveFieldString = (
  field: FieldValue | undefined,
  constants: ReadonlyMap<string, string>,
): string | undefined => {
  if (!field) return undefined;
  if (field.kind === 'string') return field.value;
  if (field.kind === 'ident') return constants.get(field.value);
  if (field.kind === 'selector') return constants.get(`${field.object}.${field.field}`);
  return undefined;
};

/**
 * Read a pair whose id and icon are each a string literal or a package
 * constant; an unresolved identifier (`id`, `live.ID`, `live.Icon`) is not an
 * icon mapping and is skipped.
 */
const pairFrom = (
  fields: Map<string, FieldValue>,
  idKey: string,
  iconKey: string,
  constants: ReadonlyMap<string, string> = new Map(),
): IconPair | null => {
  const id = fields.get(idKey);
  const icon = fields.get(iconKey);
  if (!id || !icon) return null;
  const idValue = resolveFieldString(id, constants);
  const iconValue = resolveFieldString(icon, constants);
  if (!idValue || !iconValue) return null;
  return { id: idValue, icon: iconValue };
};

const isExportedGoIdent = (name: string): boolean => /^[A-Z]/.test(name);

const findPackageName = (tokens: readonly Token[]): string | undefined => {
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i]?.kind === 'ident' && tokens[i]?.value === 'package' && tokens[i + 1]?.kind === 'ident') {
      return tokens[i + 1]!.value;
    }
  }
  return undefined;
};

const STRING_CONST_CONTINUATIONS = new Set(['+', '[', '=', '!', '<', '>']);
const IDENT_CONST_CONTINUATIONS = new Set([
  '(', '[', '.', '+', '-', '*', '/', '%', '&', '|', '^', '=', '!', '<', '>',
]);

type ConstRhs =
  | { kind: 'string'; value: string; next: number }
  | { kind: 'alias'; target: string; next: number }
  | { kind: 'skip'; next: number };

const readConstRhs = (tokens: readonly Token[], eqIndex: number): ConstRhs => {
  const rhs = tokens[eqIndex + 1];
  if (rhs?.kind === 'string') {
    const after = tokens[eqIndex + 2];
    if (after?.kind === 'punct' && STRING_CONST_CONTINUATIONS.has(after.value)) {
      return { kind: 'skip', next: eqIndex + 2 };
    }
    return { kind: 'string', value: rhs.value, next: eqIndex + 2 };
  }
  if (rhs?.kind === 'ident') {
    if (
      tokens[eqIndex + 2]?.kind === 'punct' &&
      tokens[eqIndex + 2]?.value === '.' &&
      tokens[eqIndex + 3]?.kind === 'ident'
    ) {
      const after = tokens[eqIndex + 4];
      if (after?.kind === 'punct' && IDENT_CONST_CONTINUATIONS.has(after.value)) {
        return { kind: 'skip', next: eqIndex + 4 };
      }
      return {
        kind: 'alias',
        target: `${rhs.value}.${tokens[eqIndex + 3]!.value}`,
        next: eqIndex + 4,
      };
    }
    const after = tokens[eqIndex + 2];
    if (after?.kind === 'punct' && IDENT_CONST_CONTINUATIONS.has(after.value)) {
      return { kind: 'skip', next: eqIndex + 2 };
    }
    return { kind: 'alias', target: rhs.value, next: eqIndex + 2 };
  }
  return { kind: 'skip', next: eqIndex + 1 };
};

/**
 * Package-level string constants: `const X = "..."`, entries of `const (...)`
 * blocks, and constant aliases (`const X = Y` / `const X = pkg.Y`). Function-
 * local `const` declarations (brace depth > 0) are ignored so local names such
 * as `id` never leak into package constants. Exported constants are also
 * indexed under `pkg.Name` so cross-package references such as
 * `gateway.ScienceID` resolve without leaking unexported names across packages.
 */
export const parseStringConstants = (
  sources: readonly string[],
  externalConstants: ReadonlyMap<string, string> = new Map(),
): Map<string, string> => {
  const constants = new Map<string, string>();
  const aliases: { name: string; pkg?: string; target: string }[] = [];

  for (const [key, value] of externalConstants) {
    if (key.includes('.')) constants.set(key, value);
  }

  const recordConst = (
    tokens: readonly Token[],
    name: string,
    eqIndex: number,
    pkg: string | undefined,
  ): number => {
    const parsed = readConstRhs(tokens, eqIndex);
    if (parsed.kind === 'string') {
      constants.set(name, parsed.value);
      if (pkg && isExportedGoIdent(name)) constants.set(`${pkg}.${name}`, parsed.value);
    } else if (parsed.kind === 'alias') {
      aliases.push({ name, pkg, target: parsed.target });
    }
    return parsed.next;
  };

  for (const source of sources) {
    const tokens = tokenizeGo(source);
    const pkg = findPackageName(tokens);
    let braceDepth = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.kind === 'punct') {
        if (token.value === '{') {
          braceDepth += 1;
          continue;
        }
        if (token.value === '}') {
          if (braceDepth > 0) braceDepth -= 1;
          continue;
        }
      }
      if (braceDepth !== 0) continue;
      if (token.kind !== 'ident' || token.value !== 'const') continue;
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.kind === 'ident') {
        let j = i + 2;
        if (tokens[j]?.kind === 'ident') j += 1; // `const X string = "..."`.
        if (tokens[j]?.value === '=') {
          recordConst(tokens, next.value, j, pkg);
        }
        continue;
      }
      if (next.kind === 'punct' && next.value === '(') {
        let j = i + 2;
        let parenDepth = 0;
        while (j < tokens.length) {
          const cur = tokens[j]!;
          if (cur.kind === 'punct' && cur.value === '(') {
            parenDepth += 1;
            j += 1;
            continue;
          }
          if (cur.kind === 'punct' && cur.value === ')') {
            if (parenDepth === 0) break;
            parenDepth -= 1;
            j += 1;
            continue;
          }
          if (parenDepth === 0 && cur.kind === 'ident') {
            let k = j + 1;
            if (tokens[k]?.kind === 'ident') k += 1;
            if (tokens[k]?.value === '=') {
              j = recordConst(tokens, cur.value, k, pkg);
              continue;
            }
          }
          j += 1;
        }
        i = j;
      }
    }
  }

  for (let pass = 0; pass < aliases.length; pass += 1) {
    let progressed = false;
    for (const alias of aliases) {
      if (constants.has(alias.name)) continue;
      const resolved = constants.get(alias.target);
      if (resolved !== undefined) {
        constants.set(alias.name, resolved);
        if (alias.pkg && isExportedGoIdent(alias.name)) {
          constants.set(`${alias.pkg}.${alias.name}`, resolved);
        }
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return constants;
};

/**
 * Top-level `PresetDef` entries in provider/presets.go.
 *
 * `presets` is a slice of composite literals. Only braces at the slice's own
 * level are elements; `Regions: []Region{{ID: ...}}` lives one level deeper and
 * is ignored.
 */
export const parsePresetIcons = (
  source: string,
  constants: ReadonlyMap<string, string> = new Map(),
): IconPair[] => {
  const tokens = tokenizeGo(source);
  let sliceOpen = -1;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'presets') continue;
    if (tokens[i + 1]?.value !== '=' && tokens[i + 1]?.value !== ':=') continue;
    for (let j = i + 2; j < Math.min(tokens.length, i + 12); j += 1) {
      if (tokens[j]?.kind === 'punct' && tokens[j]?.value === '{') {
        sliceOpen = j;
        break;
      }
      if (tokens[j]?.kind === 'punct' && (tokens[j]?.value === ';' || tokens[j]?.value === '}')) break;
    }
    if (sliceOpen !== -1) break;
  }
  if (sliceOpen === -1) return [];

  const pairs: IconPair[] = [];
  let i = sliceOpen + 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token.kind === 'punct' && token.value === '}') break;
    if (token.kind === 'punct' && token.value === '{') {
      const { fields, end } = readObject(tokens, i);
      const pair = pairFrom(fields, 'ID', 'Icon', constants);
      if (pair) pairs.push(pair);
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return pairs;
};

const GO_KEYWORDS_AND_BUILTINS = new Set([
  'any', 'bool', 'break', 'byte', 'case', 'chan', 'comparable', 'complex64',
  'complex128', 'const', 'continue', 'default', 'defer', 'else', 'error',
  'fallthrough', 'float32', 'float64', 'for', 'func', 'go', 'goto', 'if',
  'import', 'int', 'int8', 'int16', 'int32', 'int64', 'interface', 'map',
  'package', 'range', 'return', 'rune', 'select', 'string', 'struct', 'switch',
  'type', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'var',
]);

const findMatchingClose = (tokens: readonly Token[], open: number): number => {
  const openChar = tokens[open]?.value;
  const closeChar = openChar === '(' ? ')' : openChar === '[' ? ']' : openChar === '{' ? '}' : '';
  if (!closeChar) return -1;
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (isOpen(token)) depth += 1;
    else if (isClose(token)) {
      depth -= 1;
      if (depth === 0 && token.value === closeChar) return i;
    }
  }
  return -1;
};

const extractStructTypeName = (typeTokens: readonly Token[]): string | undefined => {
  let start = 0;
  if (typeTokens[start]?.kind === 'punct' && typeTokens[start]?.value === '*') start += 1;
  if (typeTokens.length - start !== 1) return undefined;
  const ident = typeTokens[start];
  if (ident?.kind !== 'ident') return undefined;
  if (ident.value === 'Agent' || GO_KEYWORDS_AND_BUILTINS.has(ident.value)) return undefined;
  return ident.value;
};

const parseParamStructTypes = (
  tokens: readonly Token[],
  openParen: number,
  closeParen: number,
): Map<string, string> => {
  const params = new Map<string, string>();
  const groups: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (let i = openParen + 1; i < closeParen; i += 1) {
    const token = tokens[i]!;
    if (isOpen(token)) {
      depth += 1;
      current.push(token);
      continue;
    }
    if (isClose(token)) {
      depth -= 1;
      current.push(token);
      continue;
    }
    if (depth === 0 && token.kind === 'punct' && token.value === ',') {
      groups.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) groups.push(current);

  const pending: string[] = [];
  for (const group of groups) {
    if (group.length === 1 && group[0]?.kind === 'ident') {
      pending.push(group[0].value);
      continue;
    }
    if (group.length >= 2 && group[0]?.kind === 'ident') {
      const structType = extractStructTypeName(group.slice(1));
      if (structType) {
        for (const name of pending) params.set(name, structType);
        params.set(group[0].value, structType);
      }
    }
    pending.length = 0;
  }
  return params;
};

const skipGoType = (tokens: readonly Token[], start: number): number => {
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token.kind === 'punct' && token.value === '*') {
      i += 1;
      continue;
    }
    if (token.kind === 'punct' && token.value === '[') {
      const close = findMatchingClose(tokens, i);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (token.kind === 'ident' && token.value === 'map' && tokens[i + 1]?.value === '[') {
      const close = findMatchingClose(tokens, i + 1);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (token.kind === 'ident' && token.value === 'chan') {
      i += 1;
      if (tokens[i]?.value === '<' && tokens[i + 1]?.value === '-') i += 2;
      continue;
    }
    if (token.kind === 'punct' && token.value === '<' && tokens[i + 1]?.value === '-') {
      i += 2;
      continue;
    }
    if (token.kind === 'ident' && token.value === 'func' && tokens[i + 1]?.value === '(') {
      const close = findMatchingClose(tokens, i + 1);
      if (close === -1) return -1;
      i = close + 1;
      if (tokens[i]?.value === '(') {
        const retClose = findMatchingClose(tokens, i);
        return retClose === -1 ? -1 : retClose + 1;
      }
      if (tokens[i]?.value === '{' || tokens[i]?.value === ',' || tokens[i]?.value === ')') {
        return i;
      }
      continue;
    }
    if (token.kind === 'ident') {
      i += 1;
      if (tokens[i]?.value === '.' && tokens[i + 1]?.kind === 'ident') i += 2;
      if (tokens[i]?.value === '[') {
        const close = findMatchingClose(tokens, i);
        if (close === -1) return -1;
        i = close + 1;
      }
      return i;
    }
    return -1;
  }
  return -1;
};

type FuncScope = {
  start: number;
  end: number;
  params: Map<string, string>;
};

const parseFuncScopes = (tokens: readonly Token[]): FuncScope[] => {
  const scopes: FuncScope[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'func') continue;
    let cursor = i + 1;
    const params = new Map<string, string>();

    if (tokens[cursor]?.value === '(') {
      const close = findMatchingClose(tokens, cursor);
      if (close === -1) continue;
      const firstParams = parseParamStructTypes(tokens, cursor, close);
      for (const [k, v] of firstParams) params.set(k, v);
      cursor = close + 1;

      // Method receiver `func (s *almaSide) name(...)` vs closure `func(...)`.
      if (
        tokens[cursor]?.kind === 'ident' &&
        (tokens[cursor + 1]?.value === '(' || tokens[cursor + 1]?.value === '[')
      ) {
        cursor += 1;
        if (tokens[cursor]?.value === '[') {
          const closeTypeParams = findMatchingClose(tokens, cursor);
          if (closeTypeParams === -1) continue;
          cursor = closeTypeParams + 1;
        }
        if (tokens[cursor]?.value === '(') {
          const closeParams = findMatchingClose(tokens, cursor);
          if (closeParams === -1) continue;
          const methodParams = parseParamStructTypes(tokens, cursor, closeParams);
          for (const [k, v] of methodParams) params.set(k, v);
          cursor = closeParams + 1;
        }
      }
    } else if (tokens[cursor]?.kind === 'ident') {
      cursor += 1;
      if (tokens[cursor]?.value === '[') {
        const closeTypeParams = findMatchingClose(tokens, cursor);
        if (closeTypeParams === -1) continue;
        cursor = closeTypeParams + 1;
      }
      if (tokens[cursor]?.value !== '(') continue;
      const closeParams = findMatchingClose(tokens, cursor);
      if (closeParams === -1) continue;
      const fnParams = parseParamStructTypes(tokens, cursor, closeParams);
      for (const [k, v] of fnParams) params.set(k, v);
      cursor = closeParams + 1;
    } else {
      continue;
    }

    // Locate the function body `{` after 0 or 1 return clause.
    let bodyOpen = -1;
    if (tokens[cursor]?.value === '{') {
      bodyOpen = cursor;
    } else if (tokens[cursor]?.value === '(') {
      const closeRet = findMatchingClose(tokens, cursor);
      if (closeRet !== -1 && tokens[closeRet + 1]?.value === '{') {
        bodyOpen = closeRet + 1;
      }
    } else {
      const afterRet = skipGoType(tokens, cursor);
      if (afterRet !== -1 && tokens[afterRet]?.value === '{') {
        bodyOpen = afterRet;
      }
    }
    if (bodyOpen === -1) continue;
    const bodyClose = findMatchingClose(tokens, bodyOpen);
    if (bodyClose === -1) continue;
    scopes.push({ start: bodyOpen, end: bodyClose, params });
  }
  return scopes;
};

const collectStructLiterals = (
  tokens: readonly Token[],
  funcBodies: ReadonlySet<number>,
): Map<string, Map<string, FieldValue>[]> => {
  const literals = new Map<string, Map<string, FieldValue>[]>();
  const addLiteral = (typeName: string, fields: Map<string, FieldValue>): void => {
    if (fields.size === 0) return;
    let list = literals.get(typeName);
    if (!list) {
      list = [];
      literals.set(typeName, list);
    }
    list.push(fields);
  };

  for (let i = 0; i < tokens.length - 1; i += 1) {
    // Slice of struct literals: `[]vscodeKind{{...}, {...}}` or `[]*vscodeKind{{...}}`.
    if (tokens[i]?.value === '[' && tokens[i + 1]?.value === ']') {
      let j = i + 2;
      if (tokens[j]?.value === '*') j += 1;
      const typeToken = tokens[j];
      if (
        typeToken?.kind === 'ident' &&
        typeToken.value !== 'Agent' &&
        !GO_KEYWORDS_AND_BUILTINS.has(typeToken.value) &&
        tokens[j + 1]?.value === '{'
      ) {
        let cursor = j + 2;
        while (cursor < tokens.length) {
          const token = tokens[cursor]!;
          if (token.kind === 'punct' && token.value === '}') break;
          if (token.kind === 'punct' && token.value === '{') {
            const { fields, end } = readObject(tokens, cursor);
            addLiteral(typeToken.value, fields);
            cursor = end + 1;
            continue;
          }
          cursor += 1;
        }
      }
    }

    // Direct typed struct literal: `almaSide{...}` / `&almaSide{...}`.
    const token = tokens[i]!;
    if (
      token.kind === 'ident' &&
      token.value !== 'Agent' &&
      !GO_KEYWORDS_AND_BUILTINS.has(token.value) &&
      tokens[i + 1]?.kind === 'punct' &&
      tokens[i + 1]?.value === '{' &&
      !funcBodies.has(i + 1)
    ) {
      const prev = tokens[i - 1];
      if (
        prev?.kind === 'ident' &&
        (prev.value === 'type' || prev.value === 'struct' || prev.value === 'interface')
      ) {
        continue;
      }
      if (prev?.kind === 'punct' && prev.value === '.') continue;
      const { fields } = readObject(tokens, i + 1);
      addLiteral(token.value, fields);
    }
  }
  return literals;
};

const resolveEnclosingParamType = (
  scopes: readonly FuncScope[],
  tokenIndex: number,
  paramName: string,
): string | undefined => {
  let matchedType: string | undefined;
  let smallestSpan = Number.POSITIVE_INFINITY;
  for (const scope of scopes) {
    if (scope.start < tokenIndex && tokenIndex < scope.end) {
      const paramType = scope.params.get(paramName);
      if (paramType !== undefined) {
        const span = scope.end - scope.start;
        if (span < smallestSpan) {
          smallestSpan = span;
          matchedType = paramType;
        }
      }
    }
  }
  return matchedType;
};

const findInnermostFuncScope = (
  scopes: readonly FuncScope[],
  tokenIndex: number,
): FuncScope | undefined => {
  let matched: FuncScope | undefined;
  let smallestSpan = Number.POSITIVE_INFINITY;
  for (const scope of scopes) {
    if (scope.start < tokenIndex && tokenIndex < scope.end) {
      const span = scope.end - scope.start;
      if (span < smallestSpan) {
        smallestSpan = span;
        matched = scope;
      }
    }
  }
  return matched;
};

/**
 * Collect local string `const` declarations visible at `targetIndex` within
 * its innermost enclosing function body (`scope`), respecting lexical `{...}`
 * block nesting and declaration order without crossing function boundaries.
 * Returns `packageConstants` directly when no local constants are in scope.
 */
const resolveLocalStringConstants = (
  tokens: readonly Token[],
  scope: FuncScope,
  targetIndex: number,
  packageConstants: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> => {
  const blockStack: Map<string, string>[] = [new Map()];

  const lookup = (name: string): string | undefined => {
    for (let b = blockStack.length - 1; b >= 0; b -= 1) {
      const val = blockStack[b]!.get(name);
      if (val !== undefined) return val;
    }
    return packageConstants.get(name);
  };

  const recordLocalConst = (name: string, eqIndex: number): number => {
    const parsed = readConstRhs(tokens, eqIndex);
    const active = blockStack[blockStack.length - 1]!;
    if (parsed.kind === 'string') {
      active.set(name, parsed.value);
    } else if (parsed.kind === 'alias') {
      const resolved = lookup(parsed.target);
      if (resolved !== undefined) active.set(name, resolved);
    }
    return parsed.next;
  };

  for (let i = scope.start + 1; i < targetIndex; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'punct') {
      if (token.value === '{') {
        blockStack.push(new Map());
        continue;
      }
      if (token.value === '}') {
        if (blockStack.length > 1) blockStack.pop();
        continue;
      }
    }
    if (token.kind !== 'ident' || token.value !== 'const') continue;
    const next = tokens[i + 1];
    if (!next) continue;
    if (next.kind === 'ident') {
      let j = i + 2;
      if (tokens[j]?.kind === 'ident') j += 1; // `const x string = "..."`.
      if (tokens[j]?.value === '=') {
        recordLocalConst(next.value, j);
      }
      continue;
    }
    if (next.kind === 'punct' && next.value === '(') {
      let j = i + 2;
      let parenDepth = 0;
      while (j < targetIndex) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct' && cur.value === '(') {
          parenDepth += 1;
          j += 1;
          continue;
        }
        if (cur.kind === 'punct' && cur.value === ')') {
          if (parenDepth === 0) break;
          parenDepth -= 1;
          j += 1;
          continue;
        }
        if (parenDepth === 0 && cur.kind === 'ident') {
          let k = j + 1;
          if (tokens[k]?.kind === 'ident') k += 1;
          if (tokens[k]?.value === '=') {
            j = recordLocalConst(cur.value, k);
            continue;
          }
        }
        j += 1;
      }
      i = j;
    }
  }

  let hasLocal = false;
  for (const block of blockStack) {
    if (block.size > 0) {
      hasLocal = true;
      break;
    }
  }
  if (!hasLocal) return packageConstants;

  const merged = new Map(packageConstants);
  for (const block of blockStack) {
    for (const [key, value] of block) merged.set(key, value);
  }
  return merged;
};

/**
 * `Agent{ID, Icon}` entries in agent/*.go. Typed literals (`&Agent{...}`) and
 * elements of a `[]*Agent` slice take the same shape, so every immediate
 * object carrying both keys is accepted. Helper-struct builders such as
 * `func almaAgent(s *almaSide) *Agent { return &Agent{ID: s.id, Icon: "alma"} }`
 * are also expanded against composite literals of the parameter's struct type.
 * Test files are excluded by the caller.
 */
export const parseAgentIcons = (
  source: string,
  constants: ReadonlyMap<string, string> = new Map(),
): IconPair[] => {
  const tokens = tokenizeGo(source);
  const pairs: IconPair[] = [];
  let funcScopes: FuncScope[] | undefined;
  let structLiterals: Map<string, Map<string, FieldValue>[]> | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.kind !== 'punct' || tokens[i]?.value !== '{') continue;
    const { fields } = readObject(tokens, i);
    const idField = fields.get('ID');
    const iconField = fields.get('Icon');
    if (!idField || !iconField) continue;

    let scopedConstants = constants;
    if (idField.kind === 'ident' || iconField.kind === 'ident') {
      if (!funcScopes) funcScopes = parseFuncScopes(tokens);
      const enclosing = findInnermostFuncScope(funcScopes, i);
      if (enclosing) {
        scopedConstants = resolveLocalStringConstants(tokens, enclosing, i, constants);
      }
    }

    const pair = pairFrom(fields, 'ID', 'Icon', scopedConstants);
    if (pair) {
      pairs.push(pair);
      continue;
    }

    if (idField.kind !== 'selector') continue;

    if (!funcScopes) funcScopes = parseFuncScopes(tokens);
    if (!structLiterals) {
      structLiterals = collectStructLiterals(
        tokens,
        new Set(funcScopes.map((scope) => scope.start)),
      );
    }

    const structType = resolveEnclosingParamType(funcScopes, i, idField.object);
    if (!structType) continue;
    const instances = structLiterals.get(structType);
    if (!instances || instances.length === 0) continue;

    const fixedIcon = resolveFieldString(iconField, scopedConstants);
    const iconFieldName =
      iconField.kind === 'selector' && iconField.object === idField.object
        ? iconField.field
        : undefined;
    if (!fixedIcon && !iconFieldName) continue;

    for (const instance of instances) {
      const idValue = resolveFieldString(instance.get(idField.field), constants);
      const iconValue =
        fixedIcon ??
        (iconFieldName ? resolveFieldString(instance.get(iconFieldName), constants) : undefined);
      if (idValue && iconValue) pairs.push({ id: idValue, icon: iconValue });
    }
  }
  return pairs;
};

/** `googleApp{agent: "...", icon: "..."}` descriptors in provider/*.go. */
export const parseGoogleAppIcons = (source: string): IconPair[] => {
  const tokens = tokenizeGo(source);
  const pairs: IconPair[] = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'googleApp') continue;
    const open = tokens[i + 1]?.value === '{' ? i + 1 : tokens[i + 2]?.value === '{' ? i + 2 : -1;
    if (open === -1) continue;
    const { fields } = readObject(tokens, open);
    const pair = pairFrom(fields, 'agent', 'icon');
    if (pair) pairs.push(pair);
  }
  return pairs;
};

/**
 * `case "claude": return cardFace{"Claude Code", "claude-color"}` faces in
 * provider/cards_kept.go. The display name is dropped; the pair is the agent id
 * and the icon a usage card is drawn with.
 */
export const parseAccountCardIcons = (source: string): IconPair[] => {
  const tokens = tokenizeGo(source);
  const pairs: IconPair[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'case') continue;
    const cases: string[] = [];
    let j = i + 1;
    while (j < tokens.length) {
      const token = tokens[j]!;
      if (token.kind === 'string') {
        cases.push(token.value);
        j += 1;
        continue;
      }
      if (token.kind === 'punct' && token.value === ',') {
        j += 1;
        continue;
      }
      break;
    }
    if (cases.length === 0 || tokens[j]?.value !== ':') continue;
    let k = j + 1;
    while (k < tokens.length && !(tokens[k]?.kind === 'ident' && tokens[k]?.value === 'return')) {
      if (tokens[k]?.kind === 'punct' && tokens[k]?.value === '}') break;
      k += 1;
    }
    if (tokens[k]?.kind !== 'ident' || tokens[k]?.value !== 'return') continue;
    if (tokens[k + 1]?.kind !== 'ident' || tokens[k + 1]?.value !== 'cardFace') continue;
    if (tokens[k + 2]?.value !== '{') continue;
    const { fields, end } = readObject(tokens, k + 2);
    if (fields.size > 0) continue; // A keyed cardFace is not the upstream shape.
    const first = tokens[k + 3];
    const second = tokens[k + 5];
    if (first?.kind === 'string' && tokens[k + 4]?.value === ',' && second?.kind === 'string') {
      for (const id of cases) pairs.push({ id, icon: second.value });
    }
    i = end;
  }
  return pairs;
};

/**
 * Index of the bracket that closes the one at `open`, counting every bracket
 * kind. Map types (`map[string]struct{ ... }`) put a brace pair before the
 * literal body, so depth must include `[` and `(` as well.
 */
const matchingClose = (tokens: readonly Token[], open: number): number => {
  const closers: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  const stack: string[] = [];
  for (let i = open; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'punct') continue;
    const closer = closers[token.value];
    if (closer) {
      stack.push(closer);
      continue;
    }
    if (token.value === '}' || token.value === ']' || token.value === ')') {
      if (stack[stack.length - 1] === token.value) stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return tokens.length - 1;
};

const readMovedCardStructIcon = (
  tokens: readonly Token[],
  open: number,
  close: number,
  constants: ReadonlyMap<string, string>,
): string | undefined => {
  const keyed = new Map<string, string>();
  const positional: string[] = [];
  let hasKeyed = false;
  let depth = 0;
  for (let i = open + 1; i < close; i += 1) {
    const token = tokens[i]!;
    if (isOpen(token)) {
      depth += 1;
      continue;
    }
    if (isClose(token)) {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (token.kind === 'ident' && tokens[i + 1]?.value === ':') {
      hasKeyed = true;
      const value = tokens[i + 2];
      const resolved =
        value?.kind === 'string'
          ? value.value
          : value?.kind === 'ident'
            ? constants.get(value.value)
            : undefined;
      if (resolved !== undefined) keyed.set(token.value, resolved);
      i += 2;
      continue;
    }
    if (token.kind === 'string') {
      positional.push(token.value);
      continue;
    }
    if (token.kind === 'ident') {
      const resolved = constants.get(token.value);
      if (resolved !== undefined) positional.push(resolved);
    }
  }
  return hasKeyed ? keyed.get('icon') : positional[1];
};

/**
 * A map key is a string literal or a package constant, optionally qualified
 * (`agent.MiMoID`). The last path segment is the constant name.
 */
const readMapKey = (
  tokens: readonly Token[],
  start: number,
  constants: ReadonlyMap<string, string>,
): { id?: string; next: number } => {
  const token = tokens[start];
  if (token?.kind === 'string') return { id: token.value, next: start + 1 };
  if (token?.kind !== 'ident') return { next: start + 1 };
  let name = token.value;
  let i = start + 1;
  while (tokens[i]?.value === '.' && tokens[i + 1]?.kind === 'ident') {
    name = tokens[i + 1]!.value;
    i += 2;
  }
  return { id: constants.get(name), next: i };
};

/**
 * `movedCards` from provider/plugin_usage.go:
 *
 * ```go
 * var movedCards = map[string]struct{ name, icon, site string }{
 *     MiMoID: {name: "MiMo", icon: "mimo-color", site: "https://..."},
 * }
 * ```
 *
 * The map type's own `struct{...}` brace pair is skipped by matching brackets;
 * the second field of each value is the icon. Strings only, like the other
 * parsers: a dynamic icon id is not a mapping.
 */
export const parseMovedCardIcons = (
  source: string,
  constants: ReadonlyMap<string, string> = new Map(),
): IconPair[] => {
  const tokens = tokenizeGo(source);
  let start = -1;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i]?.kind !== 'ident' || tokens[i]?.value !== 'movedCards') continue;
    const next = tokens[i + 1];
    if (next?.value !== '=' && next?.value !== ':=') continue;
    start = i + 2;
    break;
  }
  if (start === -1) return [];

  let body = -1;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === 'punct' && token.value === '{') {
      const close = matchingClose(tokens, i);
      const after = tokens[close + 1];
      // `map[string]struct{...}{`: the first brace pair is the value type, the
      // second is the literal. A named element type puts the body first.
      if (after?.kind === 'punct' && after.value === '{') body = close + 1;
      else body = i;
      break;
    }
    if (token.kind === 'punct' && token.value === ';') break;
  }
  if (body === -1) return [];

  const end = matchingClose(tokens, body);
  const pairs: IconPair[] = [];
  const seen = new Set<string>();
  let i = body + 1;
  while (i < end) {
    const { id, next } = readMapKey(tokens, i, constants);
    if (id === undefined || id === '') {
      // `readMapKey` already points one token past whatever it consumed.
      i = next;
      continue;
    }
    let j = next;
    if (tokens[j]?.value !== ':') {
      i = j + 1;
      continue;
    }
    j += 1;
    if (tokens[j]?.kind !== 'punct' || tokens[j]?.value !== '{') {
      i = j + 1;
      continue;
    }
    const valueEnd = matchingClose(tokens, j);
    const icon = readMovedCardStructIcon(tokens, j, valueEnd, constants);
    if (icon && icon !== 'generic' && !seen.has(id)) {
      seen.add(id);
      pairs.push({ id, icon });
    }
    i = valueEnd + 1;
  }
  return pairs;
};

const decodeJsEscape = (next: string): string => {
  switch (next) {
    case 'n':
      return '\n';
    case 'r':
      return '\r';
    case 't':
      return '\t';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'v':
      return '\v';
    case '0':
      return '\0';
    default:
      return next;
  }
};

/**
 * `MORE_ICONS` in internal/gui/assets/providericons.js: the array of asset
 * names offered for custom channels and relays. Comments and strings are
 * skipped structurally; only top-level strings of the array are returned, in
 * source order, without duplicates.
 */
export const parseMoreIcons = (source: string): string[] => {
  const length = source.length;

  const skipTrivia = (from: number): number => {
    let i = from;
    for (;;) {
      while (i < length && /\s/.test(source[i]!)) i += 1;
      if (source[i] === '/' && source[i + 1] === '/') {
        while (i < length && source[i] !== '\n') i += 1;
        continue;
      }
      if (source[i] === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      return i;
    }
  };

  const readString = (start: number): { value: string; end: number } | null => {
    const quote = source[start];
    if (quote !== '"' && quote !== "'" && quote !== '`') return null;
    let value = '';
    let i = start + 1;
    while (i < length) {
      const ch = source[i]!;
      if (ch === '\\') {
        const next = source[i + 1];
        if (next === undefined) return null;
        value += decodeJsEscape(next);
        i += 2;
        continue;
      }
      if (ch === quote) return { value, end: i + 1 };
      value += ch;
      i += 1;
    }
    return null;
  };

  // Skip trivia and string literals structurally so a comment or string
  // mentioning `MORE_ICONS = [...]` ahead of the real binding is ignored.
  let scan = 0;
  while (scan < length) {
    scan = skipTrivia(scan);
    if (scan >= length) break;
    const str = readString(scan);
    if (str) {
      scan = str.end;
      continue;
    }
    if (/[A-Za-z_$]/.test(source[scan]!)) {
      let identEnd = scan + 1;
      while (identEnd < length && /[A-Za-z0-9_$]/.test(source[identEnd]!)) identEnd += 1;
      const ident = source.slice(scan, identEnd);
      if (ident === 'MORE_ICONS') {
        let i = skipTrivia(identEnd);
        if (source[i] === '=') {
          i = skipTrivia(i + 1);
          if (source[i] === '[') {
            i += 1;
            const items: string[] = [];
            let depth = 0;
            while (i < length) {
              if (source[i] === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
                i = skipTrivia(i);
                continue;
              }
              const text = readString(i);
              if (text) {
                const value = text.value.trim();
                if (depth === 0 && value !== '') items.push(value);
                i = text.end;
                continue;
              }
              const ch = source[i]!;
              if (ch === '[' || ch === '{' || ch === '(') depth += 1;
              else if (ch === ']' || ch === '}' || ch === ')') {
                if (depth === 0) break;
                depth -= 1;
              }
              i += 1;
            }
            return [...new Set(items)];
          }
        }
      }
      scan = identEnd;
      continue;
    }
    scan += 1;
  }
  return [];
};

/** `plugins[].providers[]` with `plugins[].icon` from plugin/market.json. */
export const parseMarketIcons = (text: string): IconPair[] => {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof data !== 'object' || data === null) return [];
  const plugins = (data as { plugins?: unknown }).plugins;
  if (!Array.isArray(plugins)) return [];
  const pairs: IconPair[] = [];
  for (const plugin of plugins) {
    if (typeof plugin !== 'object' || plugin === null) continue;
    const icon = (plugin as { icon?: unknown }).icon;
    const providers = (plugin as { providers?: unknown }).providers;
    if (typeof icon !== 'string' || icon === '' || !Array.isArray(providers)) continue;
    for (const provider of providers) {
      if (typeof provider === 'string' && provider !== '') pairs.push({ id: provider, icon });
    }
  }
  return pairs;
};

const mergePairs = (
  target: Map<string, string>,
  pairs: readonly IconPair[],
  source: string,
  conflicts: IconConflict[],
): number => {
  let count = 0;
  for (const pair of pairs) {
    if (!pair.id || !pair.icon) continue;
    count += 1;
    const kept = target.get(pair.id);
    if (kept === undefined || (kept === 'generic' && pair.icon !== 'generic')) {
      target.set(pair.id, pair.icon);
      continue;
    }
    if (kept !== pair.icon) conflicts.push({ id: pair.id, kept, discarded: pair.icon, source });
  }
  return count;
};

/**
 * Merge the upstream sources (and optional declarative fallback overrides).
 * More specific faces win over presets, parsed upstream sources win over
 * overrides, and a real mark wins over `generic`; otherwise the first mapping
 * is kept and the conflict is reported. `movedCards` and `overrides` are
 * optional: when omitted the result keeps the legacy `counts` keys.
 */
export const mergeProviderIcons = (input: IconMergeInput): MergedIcons => {
  const icons = new Map<string, string>();
  const conflicts: IconConflict[] = [];
  const counts: MergedIcons['counts'] = {
    accountCards: mergePairs(icons, input.accountCards, 'accountCard', conflicts),
    ...(input.movedCards !== undefined
      ? { movedCards: mergePairs(icons, input.movedCards, 'movedCard', conflicts) }
      : {}),
    googleApps: mergePairs(icons, input.googleApps, 'googleApp', conflicts),
    presets: mergePairs(icons, input.presets, 'preset', conflicts),
    agents: mergePairs(icons, input.agents, 'agent', conflicts),
    market: mergePairs(icons, input.market, 'market', conflicts),
    ...(input.overrides !== undefined
      ? { overrides: mergePairs(icons, input.overrides, 'override', conflicts) }
      : {}),
  };
  return { icons: Object.fromEntries(icons), conflicts, counts };
};

/** Whether an icon name needs a bitmap fetch after the SVG 404. */
export const iconFileCandidates = (name: string): string[] =>
  name.endsWith('.svg') || name.endsWith('.png')
    ? [name]
    : [`${name}.svg`, `${name}.png`];
