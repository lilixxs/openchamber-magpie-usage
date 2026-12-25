/**
 * Compare two snapshots of `src/shared/provider-icons.generated.ts` and format
 * a concise Markdown PR description listing the old/new `SOURCE_SHA` and added,
 * changed, and removed `PROVIDER_ICONS` entries.
 */

import { readFile } from 'node:fs/promises';

import { REPO } from './sync.ts';

export type GeneratedSharedSnapshot = {
  sourceSha: string | null;
  providerIcons: Record<string, string>;
};

export type ProviderDiff = {
  oldSha: string | null;
  newSha: string | null;
  added: Array<{ id: string; icon: string }>;
  changed: Array<{ id: string; from: string; to: string }>;
  removed: Array<{ id: string; icon: string }>;
};

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Parse `SOURCE_SHA` and `PROVIDER_ICONS` from generated TypeScript source
 * without evaluating code.
 */
export const parseGeneratedShared = (source: string): GeneratedSharedSnapshot => {
  const shaMatch = /export const SOURCE_SHA\s*=\s*"([^"]+)";/.exec(source);
  const sourceSha = shaMatch?.[1] ?? null;

  const providerIcons: Record<string, string> = {};
  const blockMatch =
    /export const PROVIDER_ICONS(?::[^=]+)?\s*=\s*\{([\s\S]*?)\n\};/.exec(source);
  if (blockMatch?.[1]) {
    for (const rawLine of blockMatch[1].split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('//')) continue;
      const entry = line.endsWith(',') ? line.slice(0, -1) : line;
      const parsed = JSON.parse(`{${entry}}`) as Record<string, unknown>;
      for (const [id, icon] of Object.entries(parsed)) {
        if (typeof icon === 'string') {
          providerIcons[id] = icon;
        }
      }
    }
  }

  return { sourceSha, providerIcons };
};

export const diffProviderIcons = (
  before: GeneratedSharedSnapshot,
  after: GeneratedSharedSnapshot,
): ProviderDiff => {
  const added: Array<{ id: string; icon: string }> = [];
  const changed: Array<{ id: string; from: string; to: string }> = [];
  const removed: Array<{ id: string; icon: string }> = [];

  const allIds = [...new Set([...Object.keys(before.providerIcons), ...Object.keys(after.providerIcons)])]
    .sort(compareStrings);

  for (const id of allIds) {
    const prev = before.providerIcons[id];
    const next = after.providerIcons[id];
    if (prev === undefined && next !== undefined) {
      added.push({ id, icon: next });
    } else if (prev !== undefined && next === undefined) {
      removed.push({ id, icon: prev });
    } else if (prev !== undefined && next !== undefined && prev !== next) {
      changed.push({ id, from: prev, to: next });
    }
  }

  return {
    oldSha: before.sourceSha,
    newSha: after.sourceSha,
    added,
    changed,
    removed,
  };
};

const formatSha = (sha: string | null, repo: string): string => {
  if (!sha) return '`unknown`';
  const shortSha = sha.slice(0, 12);
  return `[\`${shortSha}\`](https://github.com/${repo}/commit/${sha}) (\`${sha}\`)`;
};

export const formatSyncPrBody = (diff: ProviderDiff, repo = REPO): string => {
  const lines: string[] = [
    `Automated sync of upstream provider icons from \`${repo}\` \`main\`.`,
    '',
    '### Upstream revision',
    `- Previous \`SOURCE_SHA\`: ${formatSha(diff.oldSha, repo)}`,
    `- New \`SOURCE_SHA\`: ${formatSha(diff.newSha, repo)}`,
  ];

  if (diff.oldSha && diff.newSha && diff.oldSha !== diff.newSha) {
    lines.push(`- Compare: https://github.com/${repo}/compare/${diff.oldSha}...${diff.newSha}`);
  }

  lines.push(
    '',
    '### Provider mapping changes',
    `- Added: **${diff.added.length}**`,
    `- Changed: **${diff.changed.length}**`,
    `- Removed: **${diff.removed.length}**`,
  );

  if (diff.added.length === 0 && diff.changed.length === 0 && diff.removed.length === 0) {
    lines.push('', '_No `PROVIDER_ICONS` mapping changes (icon assets or metadata updated)._');
  } else {
    if (diff.added.length > 0) {
      lines.push('', '#### Added providers');
      for (const item of diff.added) {
        lines.push(`- \`${item.id}\` -> \`${item.icon}\``);
      }
    }
    if (diff.changed.length > 0) {
      lines.push('', '#### Changed providers');
      for (const item of diff.changed) {
        lines.push(`- \`${item.id}\`: \`${item.from}\` -> \`${item.to}\``);
      }
    }
    if (diff.removed.length > 0) {
      lines.push('', '#### Removed providers');
      for (const item of diff.removed) {
        lines.push(`- \`${item.id}\` (was \`${item.icon}\`)`);
      }
    }
  }

  lines.push(
    '',
    '### Verification',
    '- Ran `bun run icons:sync`',
    '- Ran `bun run check` (typecheck, panel/service build, and unit tests)',
    '',
  );

  return lines.join('\n');
};

const main = async (): Promise<void> => {
  const [beforePath, afterPath] = process.argv.slice(2);
  if (!beforePath || !afterPath) {
    console.error('Usage: bun tools/icons/diff-summary.ts <before-file> <after-file>');
    process.exitCode = 2;
    return;
  }
  const [beforeSource, afterSource] = await Promise.all([
    readFile(beforePath, 'utf8'),
    readFile(afterPath, 'utf8'),
  ]);
  const diff = diffProviderIcons(
    parseGeneratedShared(beforeSource),
    parseGeneratedShared(afterSource),
  );
  process.stdout.write(formatSyncPrBody(diff));
};

if (import.meta.main) {
  await main();
}
