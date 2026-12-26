// Guards for the packaged panel: the host loads a classic script in a sandboxed
// iframe, and the panel must never reach the network or storage on its own.
import { describe, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const bundle = readFileSync(join(root, 'panel/main.js'), 'utf8');
const entry = readFileSync(join(root, 'src/panel/main.ts'), 'utf8');
const source = readFileSync(join(root, 'src/panel/app.ts'), 'utf8');
const css = readFileSync(join(root, 'panel/styles.css'), 'utf8');

describe('panel bundle', () => {
  test('is a classic script, not an ES module', () => {
    const head = bundle.trimStart();
    const classic = head.startsWith('(()=>') || head.startsWith('(function') || head.startsWith('!function');
    expect(classic).toBe(true);
    expect(/\bexport\s*[[{]/.test(bundle)).toBe(false);
    expect(/\bimport\s*[[{(]/.test(bundle)).toBe(false);
  });

  test('never reaches the network itself', () => {
    expect(bundle.includes('fetch(')).toBe(false);
    expect(bundle.includes('XMLHttpRequest')).toBe(false);
    expect(bundle.includes('http://127.0.0.1:3425')).toBe(false);
    expect(source.includes('fetch(')).toBe(false);
  });

  test('carries both locale bundles inline', () => {
    // The advanced panel deliberately inlines every locale: its sandbox forbids
    // a package fetch, and the bundle test proves no network path is added.
    expect(bundle.includes('panel.subtitle')).toBe(true);
    expect(bundle.includes('正在读取本地服务')).toBe(true);
  });

  test('uses only host instance storage, for the marker and the token pick', () => {
    for (const key of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie']) {
      expect({ key, found: bundle.includes(key) }).toEqual({ key, found: false });
    }
    // The approved exceptions: a versioned first-open marker and the token
    // pick, both in the host's instance storage. They must never carry the
    // config, path, key, order, or fold state.
    expect(source.includes('host.storage')).toBe(true);
    expect(source.includes('INIT_MARKER_KEY')).toBe(true);
    expect(source.includes('TOKENS_WITH_CACHE_KEY')).toBe(true);
    expect(source.includes("scope: 'instance'")).toBe(true);
    expect(source).not.toContain('host.storage.set(INIT_MARKER_KEY, state.');
  });

  test('talks to the service through the host bridge only', () => {
    expect(source.includes('host.serviceRequest(')).toBe(true);
    expect(entry.includes('connectHost(')).toBe(true);
    expect(entry.includes('mountPanel(')).toBe(true);
    // The entry only connects and mounts; every request goes through the seam.
    expect(entry.includes('serviceRequest(')).toBe(false);
  });

  test('carries its provider marks inline, as data URLs', () => {
    // A package-relative image path does not survive the web relay's opaque
    // origin, so every mark is part of the bundle itself: SVG documents as
    // percent-encoded SVG data URLs, raster marks as PNG data URLs.
    expect(bundle.includes('data:image/svg+xml')).toBe(true);
    expect(bundle.includes('data:image/png')).toBe(true);
  });

  test('the committed panel bundle stays within its size cap', () => {
    // Raised from 900 KiB to 1.5 MiB when the panel began carrying the same
    // provider icon set as the gateway (`MORE_ICONS`, ~131 KB), so a card's own
    // `icon` resolves without a network request. The host imposes no 900 KB
    // limit; this cap still catches accidental asset duplication.
    expect(statSync(join(root, 'panel/main.js')).size).toBeLessThan(1536 * 1024);
  });

  test('references no remote asset', () => {
    expect(/src\s*=\s*["']https?:/i.test(bundle)).toBe(false);
    expect(/url\(\s*["']?https?:/i.test(bundle)).toBe(false);
    expect(/url\(\s*["']?https?:/i.test(source)).toBe(false);
  });

  test('the generated icon set matches the shared icon contract', async () => {
    // Imported dynamically so the other bundle guards still run even while the
    // generator's files are not on disk yet.
    const panel = await import('../src/panel/logos.generated.ts');
    const shared = await import('../src/shared/provider-icons.generated.ts');
    const magpie = await import('../src/shared/magpie.ts');
    const generated = panel.GENERATED_LOGOS as Record<
      string,
      { color: boolean; svg?: string; dataUrl?: string }
    >;
    const names = new Set<string>(shared.ICON_NAMES as readonly string[]);

    expect(typeof shared.SOURCE_SHA).toBe('string');
    expect((shared.SOURCE_SHA as string).length).toBeGreaterThan(0);
    const panelSource = readFileSync(join(root, 'src/panel/logos.generated.ts'), 'utf8');
    expect(panelSource).toContain(`Upstream: yetone/magpie@${shared.SOURCE_SHA as string}`);

    // Every configured override name is either a packaged name or the generic
    // glyph the generated mapping itself uses.
    for (const [provider, name] of Object.entries(shared.PROVIDER_ICONS as Record<string, string>)) {
      expect({
        provider,
        name,
        packaged: names.has(name) || name === 'generic',
      }).toEqual({ provider, name, packaged: true });
    }
    for (const name of Object.keys(generated)) {
      expect({ name, packaged: names.has(name) }).toEqual({ name, packaged: true });
    }
    // And the packaged names are exactly the generated set plus `generic`,
    // which logos.ts hand-writes so the fallback always exists.
    for (const name of names) {
      if (name === 'generic') continue;
      expect({ name, generated: Object.hasOwn(generated, name) }).toEqual({ name, generated: true });
    }

    const entries = Object.entries(generated);
    expect(entries.length).toBeGreaterThan(0);
    for (const [name, entry] of entries) {
      expect(typeof entry.color).toBe('boolean');
      // Exactly one carrier: an SVG document or a raster data URL.
      const carriers = [entry.svg !== undefined && entry.svg !== '', entry.dataUrl !== undefined && entry.dataUrl !== ''];
      expect([name, carriers.filter(Boolean).length]).toEqual([name, 1]);
      // A mark labelled `-color` carries its brand colours; never a mask.
      if (name.endsWith('-color')) expect({ name, color: entry.color }).toEqual({ name, color: true });
      // Every bundled SVG must carry a viewBox so it scales cleanly inside .quo-mark.
      if (entry.svg !== undefined) {
        const openTag = /<svg\b[^>]*>/i.exec(entry.svg)?.[0] ?? '';
        expect({ name, hasViewBox: /(?:^|\s)viewBox\s*=/i.test(openTag) }).toEqual({
          name,
          hasViewBox: true,
        });
      }
    }

    // Regression checks for normalized viewBox and brand color classification.
    expect(generated['workbuddy-color']?.svg).toContain('viewBox="0 0 64 64"');
    expect(generated['qwenpaw']?.color).toBe(true);
    expect(generated['astrbot']?.color).toBe(true);
    for (const neutral of ['air', 'openchamber', 't3code']) {
      if (generated[neutral]) {
        expect({ neutral, color: generated[neutral]!.color }).toEqual({ neutral, color: false });
      }
    }

    // Raster marks arrive as inline PNG data URLs; both carrier kinds exist.
    expect(entries.some(([, entry]) => entry.dataUrl?.startsWith('data:image/png;base64,') === true)).toBe(true);
    expect(entries.some(([, entry]) => entry.color)).toBe(true);
    expect(entries.some(([, entry]) => !entry.color)).toBe(true);

    // The names the panel is known to rely on resolve through the generated
    // mapping, without hard-coding the whole table here.
    const providerIcons = shared.PROVIDER_ICONS as Record<string, string>;
    for (const id of [
      'claude',
      'codex',
      'copilot',
      'antigravity',
      'workbuddy',
      'openrouter',
      'alma',
      'google-vertex',
      'perplexity',
      'perplexity-decision',
      'packyapi',
      'strata',
      'magnitude',
      'remote-magpie',
      'delta',
      'deeptutor',
      'dsh-desktop',
      'juggler',
      'nextai-translator',
    ]) {
      const name = providerIcons[id];
      expect({
        id,
        mapped: name !== undefined && names.has(name) && Object.hasOwn(generated, name),
      }).toEqual({ id, mapped: true });
    }
    expect(providerIcons.paseo).toBe('paseo');
    expect(names.has('paseo')).toBe(true);
    expect(Object.hasOwn(generated, 'paseo')).toBe(true);
    expect(providerIcons['tuanjie-cowork']).toBe('tuanjie-cowork-color');
    expect(names.has('tuanjie-cowork-color')).toBe(true);
    expect(Object.hasOwn(generated, 'tuanjie-cowork-color')).toBe(true);
    expect(providerIcons['hermes#']).toBeUndefined();

    // The template's `providerIcons` defaults must remain populated and name bundled
    // marks (or `generic`), or a fresh install would render a silently broken override.
    const defaultIcons = magpie.DEFAULT_PROVIDER_ICONS as Readonly<Record<string, string>>;
    expect(defaultIcons['~keys']).toBe('magpie');
    for (const [provider, name] of Object.entries(defaultIcons)) {
      expect({ provider, name, packaged: names.has(name) || name === 'generic' }).toEqual({
        provider,
        name,
        packaged: true,
      });
    }
  });

  test('renders one pool grid per pool row', () => {
    expect(source.includes("el('div', 'q-pool')")).toBe(true);
    expect(css.includes('repeat(2, minmax(0, 1fr))')).toBe(true);
    expect(css.includes('container-type: inline-size')).toBe(true);
    expect(css.includes('@container (max-width: 260px)')).toBe(true);
  });

  test('panel icons use object-fit: contain and rem sizing anchored to 14px root', () => {
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
      expect(match).not.toBeNull();
      return match![1]!;
    };
    const quoLogo = rule('.quo-logo');
    expect(quoLogo).toContain('width: 1.5rem;');
    expect(quoLogo).toContain('height: 1.5rem;');

    const quoMark = rule('.quo-mark');
    expect(quoMark).toContain('width: 1.2143rem;');
    expect(quoMark).toContain('height: 1.2143rem;');
    expect(quoMark).toContain('object-fit: contain;');

    const quoMask = rule('.quo-mask');
    expect(quoMask).toContain('width: 1.2143rem;');
    expect(quoMask).toContain('height: 1.2143rem;');

    const iconPreview = rule('.icon-preview');
    expect(iconPreview).toContain('width: 2.2857rem;');
    expect(iconPreview).toContain('height: 2.2857rem;');

    const previewMark = rule('.icon-preview .quo-mark,\n.icon-preview .quo-mask');
    expect(previewMark).toContain('width: 1.2857rem;');
    expect(previewMark).toContain('height: 1.2857rem;');
  });

  test('styles use host colour tokens only', () => {
    expect(/#[0-9a-fA-F]{3,8}/.test(css)).toBe(false);
    expect(/\brgba?\(/.test(css)).toBe(false);
    expect(/\bhsla?\(/.test(css)).toBe(false);
    const vars = [...css.matchAll(/var\((--[A-Za-z0-9-]+)/g)].map((match) => match[1]);
    expect(vars.length).toBeGreaterThan(0);
    for (const name of vars) {
      expect({ name, host: name?.startsWith('--oc-') }).toEqual({ name, host: true });
    }
  });

  test('mounts its host controls outside onReady', () => {
    const ready = source.indexOf('host.onReady(');
    expect(ready).toBeGreaterThan(0);
    const beforeReady = source.slice(0, ready);
    expect(beforeReady.includes('mountButton(')).toBe(true);
    expect(beforeReady.includes('mountBadge(')).toBe(true);
    // One mount each: a repeated snapshot updates the same nodes.
    expect((source.match(/mountButton\(/g) ?? []).length).toBe(1);
    expect((source.match(/mountBadge\(/g) ?? []).length).toBe(1);
    // onReady only starts the loop; it must not mount another control.
    expect(source.slice(ready).includes('mountButton(')).toBe(false);
    expect(source.slice(ready).includes('mountBadge(')).toBe(false);
  });
});
