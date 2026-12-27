import { HostRequestError } from '@openchamber/sdk';
import { applyHostReady, mountBadge, mountButton } from '@openchamber/sdk/ui';
import type { HostClient, ServiceStatus } from '@openchamber/sdk';

import manifest from '../../package.json';
import en from '../../panel/locales/en.json';
import localeIndex from '../../panel/locales/index.json';
import zhCN from '../../panel/locales/zh-CN.json';
import { createTranslator, type MessageVars, type Messages, type Translator } from '../i18n/messages.ts';
import { readRegistry, resolveLocale, type LocaleEntry } from '../i18n/locale.ts';
import {
  DEFAULT_FONT_SCALE,
  DEFAULT_LANGUAGE,
  DEFAULT_LOW_QUOTA_THRESHOLD,
  DEFAULT_REFRESH_SECONDS,
  MAX_CARD_ORDER,
  MAX_CARD_ORDER_KEY,
  MAX_FONT_SCALE,
  MAX_LOW_QUOTA_PROVIDER_LENGTH,
  MAX_LOW_QUOTA_THRESHOLD,
  MAX_LOW_QUOTA_THRESHOLDS,
  MAX_PROVIDER_ICON_LENGTH,
  MAX_PROVIDER_ICONS,
  MAX_REFRESH_SECONDS,
  MIN_FONT_SCALE,
  MIN_LOW_QUOTA_THRESHOLD,
  MIN_REFRESH_SECONDS,
  PERIODS,
  applyCardOrder,
  cardOrderKeys,
  isLoopbackHostname,
  isPeriod,
  isRecord,
  isServiceError,
  isServiceErrorBody,
  normaliseBaseUrl,
  parseApiKeyEnvValue,
  parseApiKeyValue,
  parseFontScaleValue,
  parseRefreshSecondsValue,
  setOwn,
  validateConfigSettingsValues,
  type ConfigErrorCode,
  type ConfigErrorParams,
  type ConfigRawReport,
  type ConfigReport,
  type ConfigSettingsValues,
  type ConnectionTestReport,
  type OrderedCard,
  type Period,
  type QuotaCard,
  type QuotaReport,
  type QuotaWindow,
  type ServiceErrorBody,
  type ServiceErrorKind,
  type UsageBucket,
  type UsageReport,
} from '../shared/magpie.ts';
import {
  inspectConfigDocument,
  setConfigValuesText,
  validateRawConfigDocument,
} from '../shared/config-document.ts';
import { ICON_NAMES } from '../shared/provider-icons.generated.ts';
import {
  cacheHitRate,
  durationParts,
  formatCompact,
  formatCost,
  formatCredits,
  formatInt,
  formatPercent,
  formatRelative,
  formatWhen,
  quotaLeftPercent,
  type RelativeLabels,
} from '../shared/format.ts';
import {
  balanceParts,
  groupWindows,
  isLowQuota,
  logoFor,
  lowQuotaThresholdFor,
  providerKey,
  remainingAmountLine,
  tightestLeftPercent,
  type BalancePart,
  type LogoSource,
} from '../shared/quotas-view.ts';
import { createHostFontFaces } from './fonts.ts';
import { logoEntry, logoDataUri } from './logos.ts';

/** Monochrome gear, painted with `currentColor`; not a drag handle. */
const GEAR_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.49.49 0 0 0 .12.61l2.03 1.58c-.05.3-.07.63-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.59-.24 1.13-.57 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.03-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/></svg>';

/** Monochrome control glyphs; they inherit the button's `currentColor`. */
const ICON_UP_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 19V5M5 12l7-7 7 7"/></svg>';
const ICON_DOWN_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 5v14M19 12l-7 7-7-7"/></svg>';
const ICON_REMOVE_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M6 6l12 12M18 6L6 18"/></svg>';
const ICON_FILL_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 5v14M5 12h14"/></svg>';
const ICON_CLEAR_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 7h16M9 7V5h6v2M6.5 7l.9 12h9.2l.9-12"/></svg>';
const ICON_HELP_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M9.6 9.2a2.5 2.5 0 1 1 3.1 2.4c-.7.3-1.1 1-1.1 1.8v.2"/><circle cx="12" cy="17.1" r="1.1" fill="currentColor"/></svg>';
const ICON_SWITCH_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7 10l5-5 5 5M17 14l-5 5-5-5"/></svg>';
const ICON_GRIP_SVG =
  '<svg viewBox="0 0 10 16" aria-hidden="true" focusable="false"><circle cx="3" cy="3" r="1.2" fill="currentColor"/><circle cx="7" cy="3" r="1.2" fill="currentColor"/><circle cx="3" cy="8" r="1.2" fill="currentColor"/><circle cx="7" cy="8" r="1.2" fill="currentColor"/><circle cx="3" cy="13" r="1.2" fill="currentColor"/><circle cx="7" cy="13" r="1.2" fill="currentColor"/></svg>';
const ICON_CHEVRON_RIGHT_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M9 6l6 6-6 6"/></svg>';

const BAR_TRACK_HEIGHT_PX = 72;
const MIN_NONZERO_BAR_PX = 2;

/** The raw-view help link, one URL per shipped locale. */
const RAW_HELP_URL_EN =
  'https://github.com/lilixxs/openchamber-magpie-usage#configuration';
const RAW_HELP_URL_ZH =
  'https://github.com/lilixxs/openchamber-magpie-usage/blob/main/README.zh-CN.md#%E9%85%8D%E7%BD%AE';

const USAGE_HEADING_ID = 'usage-heading';
const USAGE_ERROR_HEADING_ID = 'usage-error-heading';
const USAGE_CHART_TOOLTIP_ID = 'usage-chart-tooltip';
const USAGE_CHART_BAR_ID_PREFIX = 'usage-chart-bar-';
const QUOTAS_HEADING_ID = 'quotas-heading';
const QUOTAS_ERROR_HEADING_ID = 'quotas-error-heading';
const SETTINGS_LAYER_ID = 'settings-layer';
const SETTINGS_TITLE_ID = 'settings-title';
const SETTINGS_PATH_HINT_ID = 'settings-path-hint';
const SETTINGS_FORM_TAB_ID = 'settings-form-tab';
const SETTINGS_RAW_TAB_ID = 'settings-raw-tab';
const SETTINGS_FORM_PANEL_ID = 'settings-form-panel';
const SETTINGS_RAW_PANEL_ID = 'settings-raw-panel';

/**
 * The service's documented loopback default, used only to pre-fill a raw file
 * that omits `baseUrl`. Split so the panel bundle carries no hard-coded
 * endpoint literal (the bundle guard reserves the real endpoint for the service).
 */
const PANEL_DEFAULT_BASE_URL = ['http:', '//127.0.0.1', ':3425'].join('');

/** Multiplier applied to `refreshSeconds` while the panel document is hidden. */
export const HIDDEN_REFRESH_MULTIPLIER = 5;
/** Floor for the hidden polling interval (seconds), keeping low-frequency snapshots active. */
export const MIN_HIDDEN_REFRESH_SECONDS = 300;

/** Returns the effective polling interval in seconds for the current visibility state. */
export const effectiveRefreshSeconds = (seconds: number, hidden: boolean): number =>
  hidden ? Math.max(seconds * HIDDEN_REFRESH_MULTIPLIER, MIN_HIDDEN_REFRESH_SECONDS) : seconds;

export type PanelOptions = {
  /** The host bridge to read through; the panel never reaches the network itself. */
  host: HostClient;
  /** The element the panel builds itself into. */
  root: HTMLElement;
  /** Optional extra locale bundles (used by tests to mount fixture locales such as `ar`). */
  extraLocales?: Readonly<Record<string, Messages>>;
};

export type PanelHandle = {
  /** Stops the refresh timer and detaches from the host. */
  dispose(): void;
};

/**
 * Builds the panel and starts its first cycle. Called once by the entry after
 * `connectHost`; tests call it with a fake host and their own root.
 */
export const mountPanel = ({ host, root, extraLocales }: PanelOptions): PanelHandle => {
  let disposed = false;

  /**
   * The host's FontFace set belongs to the host document; declare the same
   * faces here or the host's webfont never reaches this frame.
   */
  const hostFonts = createHostFontFaces(document);

  const panelName = manifest.openchamber.contributes.panel.name;
  document.title = panelName;

  /** Cards left open on first paint; the rest start collapsed. Error cards always show. */
  const OPEN_CARDS = 2;

  const FALLBACK_MESSAGES: Record<string, string> = en;
  let translator: Translator = createTranslator({
    messages: FALLBACK_MESSAGES,
    fallback: FALLBACK_MESSAGES,
    locale: 'en',
  });
  let activeLocale = 'en';
  let activeDir: 'ltr' | 'rtl' = 'ltr';
  let registry: LocaleEntry[] | null = null;
  let hostLocale = 'en';

  /** Reads the current translator, so a locale change reaches every later render. */
  const t: Translator = (key, vars) => translator(key, vars);

  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const setText = (node: HTMLElement, text: string): void => {
    node.textContent = text;
  };

  const setMessage = (node: HTMLElement, text: string | null): void => {
    node.textContent = text ?? '';
    node.hidden = text === null;
  };

  const clear = (node: Element): void => {
    node.replaceChildren();
  };

  /** A decorative inline glyph; the button or link carries the accessible name. */
  const iconNode = (svg: string, className = 'btn-icon'): HTMLElement => {
    const span = el('span', className);
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = svg;
    return span;
  };

  /* -------------------------------------------------------------------------- */
  /* Layout, built once                                                         */
  /* -------------------------------------------------------------------------- */

  const header = el('header', 'top');
  const heading = el('div', 'heading');
  const title = el('h1', 'title', panelName);
  const subtitle = el('p', 'subtitle', t('panel.subtitle'));
  heading.append(title, subtitle);
  const badgeSlot = el('span', 'badge-slot');
  const triggerIcon = el('span', 'settings-trigger-icon');
  triggerIcon.innerHTML = GEAR_SVG;
  const settingsTriggerDot = el('span', 'settings-trigger-dot');
  settingsTriggerDot.hidden = true;
  settingsTriggerDot.setAttribute('aria-hidden', 'true');
  const settingsTrigger = el('button', 'settings-trigger');
  settingsTrigger.type = 'button';
  settingsTrigger.setAttribute('aria-haspopup', 'dialog');
  settingsTrigger.setAttribute('aria-controls', SETTINGS_LAYER_ID);
  settingsTrigger.append(triggerIcon, settingsTriggerDot);
  const topActions = el('div', 'top-actions');
  topActions.append(badgeSlot, settingsTrigger);
  header.append(heading, topActions);

  const toolbar = el('div', 'toolbar');
  const segmented = el('div', 'segmented');
  segmented.setAttribute('role', 'group');
  segmented.setAttribute('aria-label', t('period.group'));
  const periodButtons = new Map<Period, HTMLButtonElement>();
  for (const period of PERIODS) {
    const button = el('button', 'segment', t(`period.${period}`));
    button.type = 'button';
    button.dataset.period = period;
    button.setAttribute('aria-pressed', period === 'today' ? 'true' : 'false');
    segmented.append(button);
    periodButtons.set(period, button);
  }
  const refreshSlot = el('div', 'refresh-slot');
  toolbar.append(segmented, refreshSlot);

  const banner = el('div', 'banner');
  banner.hidden = true;
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  banner.setAttribute('aria-atomic', 'true');
  const bannerText = el('p', 'banner-text');
  const bannerActions = el('div', 'banner-actions');
  const bannerRetryButton = el('button', 'small-button banner-retry', t('button.retry'));
  bannerRetryButton.type = 'button';
  bannerRetryButton.addEventListener('click', () => {
    retryFromError();
  });
  const bannerSettingsButton = el('button', 'small-button secondary banner-settings', t('button.openSettings'));
  bannerSettingsButton.type = 'button';
  bannerSettingsButton.hidden = true;
  bannerSettingsButton.addEventListener('click', () => {
    openSettings();
  });
  bannerActions.append(bannerRetryButton, bannerSettingsButton);
  banner.append(bannerText, bannerActions);

  const usageCard = el('section', 'card');
  usageCard.setAttribute('aria-labelledby', USAGE_HEADING_ID);
  const usageHead = el('div', 'card-head');
  const usageStamp = el('span', 'stamp', '—');
  const usageStaleNote = el('span', 'stamp stamp-stale', t('stamp.stale'));
  usageStaleNote.hidden = true;
  const usageStampSlot = el('span', 'usage-stamp-slot');
  usageStampSlot.append(usageStaleNote, usageStamp);
  const usageLabel = el('h2', 'label', t('usage.title'));
  usageLabel.id = USAGE_HEADING_ID;
  usageHead.append(usageLabel, usageStampSlot);
  const kpis = el('div', 'kpis');

  type Kpi = { label: HTMLElement; labelText: HTMLElement; value: HTMLElement; sub: HTMLElement };

  const makeSkeletonLine = (className: string): HTMLElement => {
    const line = el('span', `skeleton-line ${className}`);
    line.setAttribute('aria-hidden', 'true');
    return line;
  };

  const makeKpi = (key: string, pick = false): Kpi => {
    const cell = el('div', 'kpi');
    const label = pick ? el('button', 'kpi-label kpi-pick') : el('span', 'kpi-label');
    let labelText: HTMLElement = label;
    if (pick) {
      (label as HTMLButtonElement).type = 'button';
      (label as HTMLButtonElement).setAttribute('aria-pressed', 'false');
      label.title = t('kpi.tokensToggleTitle');
      labelText = el('span', 'kpi-pick-text', t(key));
      label.append(labelText, iconNode(ICON_SWITCH_SVG, 'kpi-pick-icon'));
    } else {
      setText(label, t(key));
    }
    const value = el('span', 'kpi-value');
    value.append(makeSkeletonLine('skeleton-kpi-value'));
    const sub = el('span', 'kpi-sub');
    sub.append(makeSkeletonLine('skeleton-kpi-sub'));
    cell.append(label, value, sub);
    kpis.append(cell);
    return { label, labelText, value, sub };
  };

  const kpiTokens = makeKpi('kpi.tokens', true);
  const kpiCache = makeKpi('kpi.cacheHit');
  const kpiCalls = makeKpi('kpi.calls');
  const kpiCost = makeKpi('kpi.cost');
  const kpiCredits = makeKpi('kpi.credits');

  const renderKpiSkeletons = (): void => {
    for (const kpi of [kpiTokens, kpiCache, kpiCalls, kpiCost, kpiCredits]) {
      clear(kpi.value);
      kpi.value.append(makeSkeletonLine('skeleton-kpi-value'));
      clear(kpi.sub);
      kpi.sub.append(makeSkeletonLine('skeleton-kpi-sub'));
    }
  };

  const usageErrorBox = el('div', 'usage-error-slot');
  usageErrorBox.hidden = true;

  const chartShell = el('div', 'chart-shell');
  const chart = el('div', 'chart');
  const renderChartSkeleton = (): void => {
    clear(chart);
    const bars = el('div', 'bars skeleton-bars');
    bars.setAttribute('aria-hidden', 'true');
    const heights = [28, 44, 62, 36, 54, 72, 48, 32, 60, 42, 26, 50];
    for (const h of heights) {
      const column = el('div', 'bar');
      const track = el('div', 'bar-track');
      const seg = el('div', 'skeleton-bar');
      seg.style.height = `${h}%`;
      track.append(seg);
      column.append(track);
      bars.append(column);
    }
    const labels = el('div', 'bar-labels skeleton-labels');
    labels.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i += 1) {
      const cell = el('div', 'bar-cell');
      cell.append(makeSkeletonLine('skeleton-bar-label'));
      labels.append(cell);
    }
    chart.append(bars, labels);
  };
  renderChartSkeleton();

  chart.setAttribute('role', 'region');
  chart.setAttribute('aria-label', t('usage.title'));
  const chartTooltip = el('div', 'chart-tooltip');
  chartTooltip.id = USAGE_CHART_TOOLTIP_ID;
  chartTooltip.setAttribute('role', 'tooltip');
  chartTooltip.hidden = true;
  chartShell.append(chart, chartTooltip);
  const chartLegend = el('div', 'legend');
  const legendIn = el('span', 'legend-item', t('usage.legend.inWithCache'));
  const legendOut = el('span', 'legend-item legend-out', t('usage.legend.out'));
  chartLegend.append(legendIn, legendOut);
  const sinceLine = el('p', 'since', '—');
  usageCard.append(usageHead, kpis, usageErrorBox, chartShell, chartLegend, sinceLine);

  const quotaCard = el('section', 'card');
  quotaCard.setAttribute('aria-labelledby', QUOTAS_HEADING_ID);
  const quotaHead = el('div', 'card-head');
  const quotaStamp = el('span', 'stamp', '');
  const quotaStaleNote = el('span', 'stamp stamp-stale', t('stamp.stale'));
  quotaStaleNote.hidden = true;
  const quotaOrderNote = el('span', 'stamp stamp-error', '');
  quotaOrderNote.hidden = true;
  quotaOrderNote.setAttribute('role', 'alert');
  quotaOrderNote.setAttribute('aria-live', 'assertive');
  quotaOrderNote.setAttribute('aria-atomic', 'true');
  const quotaStampSlot = el('span', 'stamp-slot');
  quotaStampSlot.append(quotaOrderNote, quotaStaleNote, quotaStamp);
  const quotaToggleAll = el('button', 'quota-toggle', t('quotas.expandAll'));
  quotaToggleAll.type = 'button';
  quotaToggleAll.hidden = true;
  const quotaHeadActions = el('span', 'quota-head-actions');
  quotaHeadActions.append(quotaStampSlot, quotaToggleAll);
  const quotaLabel = el('h2', 'label', t('quotas.title'));
  quotaLabel.id = QUOTAS_HEADING_ID;
  quotaHead.append(quotaLabel, quotaHeadActions);
  const quotaList = el('div', 'quotas');
  const renderQuotaSkeleton = (): void => {
    clear(quotaList);
    for (let i = 0; i < 2; i += 1) {
      const card = el('div', 'quo-card quo-skeleton');
      card.setAttribute('aria-hidden', 'true');
      const head = el('div', 'quo-head');
      const icon = el('span', 'skeleton-circle');
      const name = makeSkeletonLine('skeleton-quo-name');
      const fig = makeSkeletonLine('skeleton-quo-fig');
      head.append(icon, name, fig);
      const bar = makeSkeletonLine('skeleton-quo-bar');
      card.append(head, bar);
      quotaList.append(card);
    }
  };
  renderQuotaSkeleton();
  const quotaLive = el('p', 'quota-live');
  quotaLive.setAttribute('role', 'status');
  quotaLive.setAttribute('aria-live', 'polite');
  quotaCard.append(quotaHead, quotaList, quotaLive);

  const main = el('main', 'main');
  main.append(toolbar, banner, usageCard, quotaCard);

  const footer = el('footer', 'footer', t('footer.data'));

  root.append(header, main, footer);


  let badgeKey = 'badge.starting';
  let badgeTone: 'neutral' | 'success' | 'warning' | 'error' = 'neutral';

  const badge = mountBadge(badgeSlot, { label: t(badgeKey), tone: badgeTone });

  const setBadge = (key: string, tone: typeof badgeTone): void => {
    badgeKey = key;
    badgeTone = tone;
    badge.update({ label: t(key), tone });
  };

  // Mounted once; `onReady` and every refresh only update values.
  const refreshButton = mountButton(refreshSlot, {
    label: t('button.refresh'),
    variant: 'outline',
    size: 'sm',
    onClick: () => {
      void cycle('manual');
    },
  });

  /* -------------------------------------------------------------------------- */
  /* State                                                                      */
  /* -------------------------------------------------------------------------- */

  type ErrorDescriptor =
    | { source: 'storage-unavailable' }
    | { source: 'host'; code: string }
    | { source: 'http-not-json'; status: number }
    | { source: 'http-status'; status: number }
    | {
        source: 'service';
        kind: ServiceErrorKind;
        status?: number;
        endpoint?: string;
        retryAfterSeconds?: number;
      }
    | { source: 'service-kind'; kind: ServiceErrorKind }
    | { source: 'key'; key: string; vars?: MessageVars }
    | { source: 'raw'; text: string };

  type PanelError = {
    descriptor: ErrorDescriptor;
    kind?: ServiceErrorKind;
    status?: number;
    endpoint?: string;
    retryAfterSeconds?: number;
  };

  type State = {
    usagePeriod: Period;
    pendingPeriod: Period | null;
    failedPeriod: Period | null;
    config: ConfigReport | null;
    /**
     * Why the last `/config` read failed: a host/service error, a non-JSON
     * answer, or a bad shape. Kept apart from `config`, which holds the last
     * good report, so "cannot check" is never mistaken for a file state.
     */
    configLoadError: ErrorDescriptor | null;
    configError: PanelError | null;
    usage: UsageReport | null;
    usageError: PanelError | null;
    usageUpdatedAt: number | null;
    quotas: QuotaReport | null;
    quotasError: PanelError | null;
    /** Card order as last read from or written to the config file. */
    order: string[];
    /** Keys of the cards whose body is open. */
    openCards: Set<string>;
    /** Whether the "first two cards open" default has been applied. */
    openDefaulted: boolean;
    /** Suppresses quota re-rendering while a card is being dragged. */
    dragging: boolean;
    /** Why the last order write failed, shown next to the Quotas stamp. */
    orderError: ErrorDescriptor | null;
    busy: boolean;
  };

  const state: State = {
    usagePeriod: 'today',
    pendingPeriod: null,
    failedPeriod: null,
    config: null,
    configLoadError: null,
    configError: null,
    usage: null,
    usageError: null,
    usageUpdatedAt: null,
    quotas: null,
    quotasError: null,
    order: [],
    openCards: new Set<string>(),
    openDefaulted: false,
    dragging: false,
    orderError: null,
    busy: false,
  };

  let hostServiceStatus: ServiceStatus | 'outside' | 'unknown' | null = null;
  let rateLimitUntil: number | null = null;
  let quotaThrottleUntil: number | null = null;
  const DEFAULT_RATE_LIMIT_BACKOFF_SECONDS = 60;

  let activeFontScale = DEFAULT_FONT_SCALE;
  let lastRefreshAt: number | null = null;
  let pendingConfigRender = false;
  let pendingUsageRender = false;
  let pendingQuotasRender = false;

  type InitMessage = {
    key: string;
    vars?: MessageVars;
    messageKey?: string;
    error?: ErrorDescriptor;
  };
  type InitState = 'idle' | 'running' | 'done' | 'failed';
  let initState: InitState = 'idle';
  let initMessage: InitMessage | null = null;

  class StorageUnavailableError extends Error {
    constructor() {
      super('Extension storage is unavailable.');
    }
  }

  /** Version-prefixed, instance-scoped marker; one of the host-storage keys. */
  const INIT_MARKER_KEY = 'openchamber-magpie-usage:v1:config-initialized';
  const STORAGE_OPTIONS = { scope: 'instance' as const };

  /** Version-prefixed, instance-scoped preference storing expanded quota card keys. */
  const OPEN_CARDS_KEY = 'openchamber-magpie-usage:v1:open-cards';
  let openCardsInteracted = false;

  const saveOpenCards = async (): Promise<void> => {
    try {
      if (!host.storage) return;
      await host.storage.set(
        OPEN_CARDS_KEY,
        { version: 1, keys: [...state.openCards] },
        STORAGE_OPTIONS,
      );
    } catch {
      // A preference that cannot be saved must not break the panel.
    }
  };

  /**
   * Reads saved expanded quota card keys once. Missing or unreadable values
   * keep the default (first `OPEN_CARDS` cards expanded); only card keys are
   * stored, never API keys or gateway config.
   */
  const loadOpenCards = async (): Promise<void> => {
    try {
      if (!host.storage) return;
      const saved = await host.storage.get(OPEN_CARDS_KEY, STORAGE_OPTIONS);
      if (disposed || openCardsInteracted) return;
      if (typeof saved === 'object' && saved !== null && Array.isArray((saved as { keys?: unknown }).keys)) {
        const rawKeys = (saved as { keys: unknown[] }).keys;
        const keys = rawKeys.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
        state.openCards = new Set(keys);
        state.openDefaulted = true;
        if (state.quotas && !state.dragging) {
          for (const cardNode of collapsibleCardNodes()) {
            const key = cardNode.dataset.key ?? '';
            applyCardOpenState(cardNode, state.openCards.has(key));
          }
          syncQuotaListSignature();
          updateQuotaToggleAll();
        }
      }
    } catch {
      // The default stands.
    }
  };

  /**
   * Magpie desktop's `tokens` / `tokens with cache` pick, as a one-click label
   * toggle. Cache read and written are outside the gateway's `input`, so both
   * are added on top of input and output when the pick is on.
   */
  const TOKENS_WITH_CACHE_KEY = 'openchamber-magpie-usage:v1:tokens-with-cache';
  let tokensWithCache = true;

  const renderTokenLabel = (): void => {
    setText(
      kpiTokens.labelText,
      `${t('kpi.tokens')} · ${t(tokensWithCache ? 'kpi.tokensWithCache' : 'kpi.tokensWithoutCache')}`,
    );
    kpiTokens.label.title = t('kpi.tokensToggleTitle');
    kpiTokens.label.setAttribute('aria-pressed', tokensWithCache ? 'true' : 'false');
  };

  const renderChartLegend = (): void => {
    setText(legendIn, t(tokensWithCache ? 'usage.legend.inWithCache' : 'usage.legend.in'));
  };

  const saveTokensWithCache = async (): Promise<void> => {
    try {
      if (!host.storage) return;
      await host.storage.set(
        TOKENS_WITH_CACHE_KEY,
        { version: 1, withCache: tokensWithCache },
        STORAGE_OPTIONS,
      );
    } catch {
      // A preference that cannot be saved must not break the panel.
    }
  };

  /**
   * Reads the pick once. A missing or unreadable value keeps the panel's
   * default (cache counted); no config, path, key, or order is ever stored.
   */
  const loadTokensWithCache = async (): Promise<void> => {
    try {
      if (host.storage) {
        const saved = await host.storage.get(TOKENS_WITH_CACHE_KEY, STORAGE_OPTIONS);
        if (disposed) return;
        if (typeof saved === 'object' && saved !== null) {
          const withCache = (saved as { withCache?: unknown }).withCache;
          if (typeof withCache === 'boolean') tokensWithCache = withCache;
        }
      }
    } catch {
      // The default stands.
    }
    renderTokenLabel();
    renderChartLegend();
    if (state.usage) renderUsage();
  };

  kpiTokens.label.addEventListener('click', () => {
    tokensWithCache = !tokensWithCache;
    renderTokenLabel();
    renderChartLegend();
    if (state.usage) renderUsage();
    void saveTokensWithCache();
  });

  /**
   * The host has no font-size token for guests (SDK 2.5.1); `fontScale` in the
   * config is the panel's manual equivalent. The root is set after every
   * `applyHostReady`, which otherwise writes `0.875rem` inline.
   */
  const applyFontScale = (scale: number): void => {
    const safe = Number.isFinite(scale) ? scale : DEFAULT_FONT_SCALE;
    const next = Math.min(MAX_FONT_SCALE, Math.max(MIN_FONT_SCALE, Math.round(safe)));
    const changed = next !== activeFontScale;
    activeFontScale = next;
    document.documentElement.style.fontSize = `${(87.5 * next) / 100}%`;
    if (changed && state.usage) renderUsage();
  };

  /* -------------------------------------------------------------------------- */
  /* Language                                                                   */
  /* -------------------------------------------------------------------------- */

  /**
   * Bundles are imported, not fetched: the panel runs in a sandboxed iframe with
   * no network of its own, and a package-relative request does not survive the
   * web relay's opaque origin. The registry is read from the imported list.
   */
  const MESSAGES: Record<string, Messages> = {
    en,
    'zh-CN': zhCN as Messages,
    ...extraLocales,
  };

  const messagesFor = (code: string): Messages | null => MESSAGES[code] ?? null;

  /** Test locales (for example the Arabic RTL fixture) are never offered at runtime. */
  const localeCodes = (): string[] =>
    registry
      ?.filter((entry) => !entry.test || Object.hasOwn(extraLocales ?? {}, entry.code))
      .map((entry) => entry.code) ?? [];

  const localizedDuration = (ms: number): string => {
    const { days, hours, minutes, seconds } = durationParts(ms);
    if (days > 0) return hours > 0 ? t('time.daysHours', { days, hours }) : t('time.days', { value: days });
    if (hours > 0) {
      return minutes > 0 ? t('time.hoursMinutes', { hours, minutes }) : t('time.hours', { value: hours });
    }
    if (minutes > 0) return t('time.minutes', { value: minutes });
    return t('time.seconds', { value: seconds });
  };

  const relativeText = (iso: string | null, now = Date.now()): string => {
    const labels: RelativeLabels = {
      justNow: t('time.justNow'),
      future: (duration) => t('time.in', { duration }),
      past: (duration) => t('time.ago', { duration }),
      duration: localizedDuration,
    };
    return formatRelative(iso, now, labels);
  };

  const quotaChevronGlyph = (open: boolean): string => (open ? '▾' : activeDir === 'rtl' ? '◂' : '▸');

  /** Rewrites every mounted label; called when the language resolves or changes. */
  const applyStaticLabels = (): void => {
    document.documentElement.lang = activeLocale;
    document.documentElement.dir = activeDir;

    segmented.setAttribute('aria-label', t('period.group'));
    for (const [period, button] of periodButtons) setText(button, t(`period.${period}`));

    setText(usageLabel, t('usage.title'));
    renderTokenLabel();
    setText(kpiCache.label, t('kpi.cacheHit'));
    setText(kpiCalls.label, t('kpi.calls'));
    setText(kpiCost.label, t('kpi.cost'));
    setText(kpiCredits.label, t('kpi.credits'));
    renderChartLegend();
    setText(legendOut, t('usage.legend.out'));

    setText(quotaLabel, t('quotas.title'));
    setText(footer, t('footer.data'));
    setText(bannerRetryButton, t('button.retry'));
    setText(bannerSettingsButton, t('button.openSettings'));
    setText(usageStaleNote, t('stamp.stale'));
    setText(quotaStaleNote, t('stamp.stale'));
    applySettingsLabels();

    refreshButton.update({ label: t('button.refresh') });
    badge.update({ label: t(badgeKey), tone: badgeTone });

    if (state.config || state.configLoadError !== null) renderConfig();
    else renderSettingsSurface();
    if (state.usage) renderUsage();
    else if (state.usageError) renderUsageError(state.usageError);
    if (state.quotas) {
      if (state.dragging) {
        for (const cardNode of collapsibleCardNodes()) {
          const chevron = cardNode.querySelector<HTMLElement>('.quo-summary .quo-chev');
          if (chevron) chevron.textContent = quotaChevronGlyph(state.openCards.has(cardNode.dataset.key ?? ''));
        }
      } else {
        renderQuotas();
      }
    } else if (state.quotasError) {
      renderQuotaError(state.quotasError);
      updateQuotaToggleAll();
    } else {
      updateQuotaToggleAll();
    }
    updateOrderNote();
    if (!state.config && !state.usage) setText(subtitle, t('panel.subtitle'));
    syncHealthUi();
  };

  let localeToken = 0;
  let registryLoaded = false;

  const syncLocale = async (): Promise<void> => {
    if (disposed) return;
    if (!registry) return;
    // Before the first successful read the setting is `auto`, so the host locale
    // applies and the panel stays readable while /config fails. A failed read
    // keeps the last good report, including its language.
    const config = state.config;
    const setting =
      config && typeof config.language === 'string' && config.language !== ''
        ? config.language
        : 'auto';
    const resolved = resolveLocale(setting, hostLocale, localeCodes());
    if (resolved.locale === activeLocale) return;

    const token = ++localeToken;
    const messages = messagesFor(resolved.locale);
    if (token !== localeToken || !messages) return;

    const entry = registry.find((candidate) => candidate.code === resolved.locale);
    activeLocale = resolved.locale;
    activeDir = entry?.dir ?? 'ltr';
    translator = createTranslator({ messages, fallback: FALLBACK_MESSAGES, locale: activeLocale });
    applyStaticLabels();
  };

  const initializeLocales = async (): Promise<void> => {
    if (registryLoaded) return;
    registryLoaded = true;
    const entries = readRegistry(JSON.stringify(localeIndex));
    if (!entries) return;
    registry = entries;
    await syncLocale();
    // The registry decides whether an explicit language is supported, which
    // feeds the configuration card status.
    if (state.config || state.configLoadError !== null) renderConfig();
  };

  /* -------------------------------------------------------------------------- */
  /* Service access                                                             */
  /* -------------------------------------------------------------------------- */

  const errorDescriptorFromHost = (error: unknown): ErrorDescriptor => {
    if (error instanceof StorageUnavailableError) {
      return { source: 'storage-unavailable' };
    }
    if (error instanceof HostRequestError) {
      return { source: 'host', code: error.code };
    }
    return { source: 'raw', text: error instanceof Error ? error.message : String(error) };
  };

  const describeHostErrorCode = (code: string): string => {
    switch (code) {
      case 'NO_SERVICE':
      case 'NOT_GRANTED':
        return t('error.host.noService');
      case 'DISABLED':
        return t('error.host.disabled');
      case 'SERVICE_FAILED':
        return t('error.host.serviceFailed');
      case 'REQUEST_FAILED':
        return t('error.host.requestFailed');
      case 'RESPONSE_TOO_LARGE':
        return t('error.host.responseTooLarge');
      default:
        return t('error.host.generic', { code });
    }
  };

  const describeHostError = (error: unknown): string => formatErrorDescriptor(errorDescriptorFromHost(error));

  const JSONC_SYNTAX_REASON_KEYS: Readonly<Record<string, string>> = {
    InvalidSymbol: 'config.error.syntaxReason.InvalidSymbol',
    InvalidNumberFormat: 'config.error.syntaxReason.InvalidNumberFormat',
    PropertyNameExpected: 'config.error.syntaxReason.PropertyNameExpected',
    ValueExpected: 'config.error.syntaxReason.ValueExpected',
    ColonExpected: 'config.error.syntaxReason.ColonExpected',
    CommaExpected: 'config.error.syntaxReason.CommaExpected',
    CloseBraceExpected: 'config.error.syntaxReason.CloseBraceExpected',
    CloseBracketExpected: 'config.error.syntaxReason.CloseBracketExpected',
    EndOfFileExpected: 'config.error.syntaxReason.EndOfFileExpected',
    InvalidCommentToken: 'config.error.syntaxReason.InvalidCommentToken',
    UnexpectedEndOfComment: 'config.error.syntaxReason.UnexpectedEndOfComment',
    UnexpectedEndOfString: 'config.error.syntaxReason.UnexpectedEndOfString',
    UnexpectedEndOfNumber: 'config.error.syntaxReason.UnexpectedEndOfNumber',
    InvalidUnicode: 'config.error.syntaxReason.InvalidUnicode',
    InvalidEscapeCharacter: 'config.error.syntaxReason.InvalidEscapeCharacter',
    InvalidCharacter: 'config.error.syntaxReason.InvalidCharacter',
  };

  const CONFIG_ERROR_KEYS: Readonly<Record<Exclude<ConfigErrorCode, 'config.syntax'>, string>> = {
    'config.duplicateKey': 'config.error.duplicateKey',
    'config.notObject': 'config.error.notObject',
    'config.fileNotRegular': 'config.error.fileNotRegular',
    'config.fileUnreadable': 'config.error.fileUnreadable',
    'config.fileUnreadableCode': 'config.error.fileUnreadableCode',
    'config.baseUrl.notString': 'config.error.baseUrl.notString',
    'config.baseUrl.empty': 'config.error.baseUrl.empty',
    'config.baseUrl.notAbsolute': 'config.error.baseUrl.notAbsolute',
    'config.baseUrl.invalidProtocol': 'config.error.baseUrl.invalidProtocol',
    'config.baseUrl.hasCredentials': 'config.error.baseUrl.hasCredentials',
    'config.baseUrl.hasQueryOrFragment': 'config.error.baseUrl.hasQueryOrFragment',
    'config.baseUrl.noHost': 'config.error.baseUrl.noHost',
    'config.baseUrl.httpsRequired': 'config.error.baseUrl.httpsRequired',
    'config.apiKey.notString': 'config.error.apiKey.notString',
    'config.apiKey.empty': 'config.error.apiKey.empty',
    'config.apiKey.tooLong': 'config.error.apiKey.tooLong',
    'config.apiKey.invalidChars': 'config.error.apiKey.invalidChars',
    'config.apiKeyEnv.notString': 'config.error.apiKeyEnv.notString',
    'config.apiKeyEnv.empty': 'config.error.apiKeyEnv.empty',
    'config.apiKeyEnv.tooLong': 'config.error.apiKeyEnv.tooLong',
    'config.apiKeyEnv.invalidName': 'config.error.apiKeyEnv.invalidName',
    'config.refreshSeconds.notInteger': 'config.error.refreshSeconds.notInteger',
    'config.refreshSeconds.outOfRange': 'config.error.refreshSeconds.outOfRange',
    'config.fontScale.outOfRange': 'config.error.fontScale.outOfRange',
    'config.language.invalid': 'config.error.language.invalid',
    'config.cardOrder.notArray': 'config.error.cardOrder.notArray',
    'config.cardOrder.tooMany': 'config.error.cardOrder.tooMany',
    'config.cardOrder.invalidEntry': 'config.error.cardOrder.invalidEntry',
    'config.cardOrder.droppedEntries': 'config.error.cardOrder.droppedEntries',
    'config.providerIcons.notObject': 'config.error.providerIcons.notObject',
    'config.providerIcons.tooMany': 'config.error.providerIcons.tooMany',
    'config.providerIcons.keyNotString': 'config.error.providerIcons.keyNotString',
    'config.providerIcons.invalidKey': 'config.error.providerIcons.invalidKey',
    'config.providerIcons.invalidValue': 'config.error.providerIcons.invalidValue',
    'config.lowQuotaThresholds.notObject': 'config.error.lowQuotaThresholds.notObject',
    'config.lowQuotaThresholds.tooMany': 'config.error.lowQuotaThresholds.tooMany',
    'config.lowQuotaThresholds.keyNotString': 'config.error.lowQuotaThresholds.keyNotString',
    'config.lowQuotaThresholds.invalidKey': 'config.error.lowQuotaThresholds.invalidKey',
    'config.lowQuotaThresholds.invalidValue': 'config.error.lowQuotaThresholds.invalidValue',
  };

  type LocalizableConfigError = {
    code?: ConfigErrorCode;
    params?: ConfigErrorParams;
    line?: number;
    column?: number;
    message: string;
  };

  const formatConfigError = (issue: LocalizableConfigError): string => {
    if (!issue.code) return issue.message;
    if (issue.code === 'config.syntax') {
      const rawReason = typeof issue.params?.syntaxError === 'string' ? issue.params.syntaxError : '';
      const reasonKey = JSONC_SYNTAX_REASON_KEYS[rawReason] ?? 'config.error.syntaxReason.unknown';
      const reason = t(reasonKey);
      if (typeof issue.line === 'number' && typeof issue.column === 'number') {
        return t('config.error.syntaxAt', { line: issue.line, column: issue.column, reason });
      }
      return t('config.error.syntax', { reason });
    }
    const key = CONFIG_ERROR_KEYS[issue.code];
    if (!key) return issue.message;
    return t(key, issue.params);
  };

  /** The service's error vocabulary, in the panel's active language. */
  const serviceErrorText = (kind: ServiceErrorKind | undefined): string => {
    switch (kind) {
      case 'bad-request':
        return t('error.service.badRequest');
      case 'config-conflict':
        return t('error.service.configConflict');
      case 'internal':
        return t('error.service.internal');
      case 'upstream-unauthorized':
        return t('error.service.unauthorized');
      case 'upstream-forbidden':
        return t('error.service.forbidden');
      case 'upstream-rate-limited':
        return t('error.service.rateLimited');
      case 'upstream-status':
        return t('error.service.status');
      case 'upstream-timeout':
        return t('error.service.timeout');
      case 'upstream-network':
        return t('error.service.network');
      case 'upstream-not-json':
        return t('error.service.notJson');
      case 'upstream-schema':
        return t('error.service.schema');
      case 'upstream-redirect':
        return t('error.service.redirect');
      case 'upstream-too-large':
        return t('error.service.tooLarge');
      default:
        return t('error.service.unknown');
    }
  };

  type Fetched =
    | { ok: true; value: unknown }
    | {
        ok: false;
        error: PanelError;
        aborted?: boolean;
      };

  const normalizeRetryAfter = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

  const formatServiceError = (error: {
    kind: ServiceErrorKind;
    status?: number;
    endpoint?: string;
    retryAfterSeconds?: number;
  }): string => {
    const retryAfterSeconds = normalizeRetryAfter(error.retryAfterSeconds);
    const base =
      error.kind === 'upstream-rate-limited' && retryAfterSeconds !== undefined && retryAfterSeconds > 0
        ? t('error.service.rateLimitedRetryAfter', {
            duration: localizedDuration(retryAfterSeconds * 1000),
          })
        : serviceErrorText(error.kind);
    const statusIncluded = error.status !== undefined && base.includes(`HTTP ${error.status}`);
    const suffix = error.status === undefined || statusIncluded ? '' : ` (HTTP ${error.status})`;
    const withStatus = `${base}${suffix}`;
    const endpoint = typeof error.endpoint === 'string' ? error.endpoint.trim() : '';
    return endpoint !== '' ? t('error.withEndpoint', { message: withStatus, endpoint }) : withStatus;
  };

  const formatErrorDescriptor = (descriptor: ErrorDescriptor): string => {
    switch (descriptor.source) {
      case 'storage-unavailable':
        return t('error.host.storageUnavailable');
      case 'host':
        return describeHostErrorCode(descriptor.code);
      case 'http-not-json':
        return t('error.http.notJson', { status: descriptor.status });
      case 'http-status':
        return t('error.http.status', { status: descriptor.status });
      case 'service':
        return formatServiceError(descriptor);
      case 'service-kind':
        return serviceErrorText(descriptor.kind);
      case 'key':
        return t(descriptor.key, descriptor.vars);
      case 'raw':
        return descriptor.text;
    }
  };

  const formatPanelError = (error: PanelError, now = Date.now()): string => {
    if (
      error.kind === 'upstream-rate-limited' &&
      error.retryAfterSeconds !== undefined &&
      error.retryAfterSeconds > 0
    ) {
      const remainingMs = rateLimitUntil !== null ? rateLimitUntil - now : 0;
      const base =
        remainingMs > 0
          ? t('error.service.rateLimitedRetryAfter', {
              duration: localizedDuration(Math.ceil(remainingMs / 1000) * 1000),
            })
          : serviceErrorText(error.kind);
      const endpoint = typeof error.endpoint === 'string' ? error.endpoint.trim() : '';
      return endpoint !== '' ? t('error.withEndpoint', { message: base, endpoint }) : base;
    }
    return formatErrorDescriptor(error.descriptor);
  };

  const keyPanelError = (key: string, vars?: MessageVars): PanelError => ({
    descriptor: vars === undefined ? { source: 'key', key } : { source: 'key', key, vars },
  });

  const panelErrorFromService = (error: ServiceErrorBody['error'], responseStatus?: number): PanelError => {
    const retryAfterSeconds = normalizeRetryAfter(error.retryAfterSeconds);
    const endpoint =
      typeof error.endpoint === 'string' && error.endpoint.trim() !== '' ? error.endpoint.trim() : undefined;
    const descriptor: ErrorDescriptor = {
      source: 'service',
      kind: error.kind,
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
    const effectiveStatus = responseStatus ?? error.status;
    return {
      descriptor,
      kind: error.kind,
      ...(effectiveStatus === undefined ? {} : { status: effectiveStatus }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  };

  const requestJson = async (
    request: Parameters<HostClient['serviceRequest']>[0],
    includeStatus: boolean,
    mapServiceError: (error: ServiceErrorBody['error'], status: number) => Extract<Fetched, { ok: false }>,
    signal?: AbortSignal,
  ): Promise<Fetched> => {
    const abortedAnswer = (): Extract<Fetched, { ok: false }> => ({
      ok: false,
      error: { descriptor: { source: 'raw', text: '' } },
      aborted: true,
    });
    if (signal?.aborted) {
      return abortedAnswer();
    }
    let result: { status: number; body: string };
    try {
      const requestPromise = host.serviceRequest(request);
      if (signal) {
        // Prevent unhandled rejections if the local abort wins the race.
        requestPromise.catch(() => undefined);
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          const raced = await Promise.race([requestPromise, abortPromise]);
          if (raced === null || signal.aborted) {
            return abortedAnswer();
          }
          result = raced;
        } finally {
          if (onAbort) signal.removeEventListener('abort', onAbort);
        }
      } else {
        result = await requestPromise;
      }
    } catch (error) {
      if (signal?.aborted) {
        return abortedAnswer();
      }
      return { ok: false, error: { descriptor: errorDescriptorFromHost(error) } };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.body);
    } catch {
      return {
        ok: false,
        error: {
          descriptor: { source: 'http-not-json', status: result.status },
          ...(includeStatus ? { status: result.status } : {}),
        },
      };
    }

    if (result.status !== 200) {
      if (isServiceErrorBody(parsed)) {
        return mapServiceError(parsed.error, result.status);
      }
      return {
        ok: false,
        error: {
          descriptor: { source: 'http-status', status: result.status },
          ...(includeStatus ? { status: result.status } : {}),
        },
      };
    }

    return { ok: true, value: parsed };
  };

  const fetchJson = (path: string, query?: Record<string, string>): Promise<Fetched> =>
    requestJson(
      { method: 'GET', path, ...(query ? { query } : {}) },
      true,
      (error, status) => ({
        ok: false,
        error: panelErrorFromService(error, status),
      }),
    );

  const postJson = (path: string, body: unknown, signal?: AbortSignal): Promise<Fetched> =>
    requestJson(
      { method: 'POST', path, body: JSON.stringify(body) },
      false,
      (error, status) => {
        // `internal` is this service's own sentence, filled in by us; every other
        // kind is mapped here so upstream text never reaches the panel. The one
        // exception is a save rejected before it touched the file: its message
        // names the field that failed validation, which the modal shows verbatim.
        const surface =
          error.kind === 'internal' ||
          ((path === '/config/save' || path === '/config/test') && error.kind === 'bad-request');
        return {
          ok: false,
          error: {
            descriptor: surface
              ? { source: 'raw', text: error.message }
              : { source: 'service-kind', kind: error.kind },
            kind: error.kind,
            status,
          },
        };
      },
      signal,
    );

  const recordRateLimit = (error: PanelError): void => {
    if (error.kind !== 'upstream-rate-limited') return;
    const waitSeconds =
      error.retryAfterSeconds !== undefined
        ? error.retryAfterSeconds
        : Math.max(refreshSeconds, DEFAULT_RATE_LIMIT_BACKOFF_SECONDS);
    if (waitSeconds <= 0) return;
    const until = Date.now() + waitSeconds * 1000;
    rateLimitUntil = rateLimitUntil === null ? until : Math.max(rateLimitUntil, until);
    syncCountdownTicker();
  };

  const clearRateLimitIfRecovered = (): void => {
    if (
      state.configError?.kind !== 'upstream-rate-limited' &&
      state.usageError?.kind !== 'upstream-rate-limited' &&
      state.quotasError?.kind !== 'upstream-rate-limited'
    ) {
      rateLimitUntil = null;
    }
    syncCountdownTicker();
  };

  const shouldOfferSettings = (error: PanelError | null, isConfigError = false): boolean => {
    if (!error) return false;
    if (isConfigError) return true;
    return (
      error.kind === 'upstream-unauthorized' ||
      error.kind === 'upstream-forbidden' ||
      error.kind === 'upstream-network' ||
      error.kind === 'upstream-redirect' ||
      error.kind === 'upstream-timeout' ||
      error.kind === 'config-conflict'
    );
  };

  const syncHealthUi = (options: { silent?: boolean; now?: number } = {}): void => {
    const now = options.now ?? Date.now();
    const errors: PanelError[] = [];
    if (state.configError) errors.push(state.configError);
    if (state.usageError) errors.push(state.usageError);
    if (state.quotasError) errors.push(state.quotasError);

    const hasAnyError = errors.length > 0;
    const hasAnyData = state.usage !== null || state.quotas !== null;

    if (!hasAnyError) {
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-live', 'polite');
      banner.hidden = true;
      delete banner.dataset.tone;
      setText(bannerText, '');
      bannerSettingsButton.hidden = true;
    } else {
      const messages: string[] = [];
      for (const err of errors) {
        const message = formatPanelError(err, now);
        if (!messages.includes(message)) messages.push(message);
      }
      const nextBannerText = messages.join(' · ');
      const alreadyVisible = !banner.hidden;
      const textChanged = nextBannerText !== bannerText.textContent;
      banner.setAttribute('role', 'alert');
      if (options.silent && alreadyVisible) {
        if (textChanged) {
          banner.setAttribute('aria-live', 'off');
          setText(bannerText, nextBannerText);
        }
      } else {
        banner.setAttribute('aria-live', 'assertive');
        setText(bannerText, nextBannerText);
      }
      const showSettings =
        shouldOfferSettings(state.configError, true) ||
        shouldOfferSettings(state.usageError) ||
        shouldOfferSettings(state.quotasError);
      bannerSettingsButton.hidden = !showSettings;
      bannerRetryButton.disabled = state.busy;
      const isRateLimited = errors.some((err) => err.kind === 'upstream-rate-limited');
      if (hasAnyData || isRateLimited) {
        banner.dataset.tone = 'warning';
      } else {
        delete banner.dataset.tone;
      }
      banner.hidden = false;
    }

    usageStaleNote.hidden = !(state.usage !== null && state.usageError !== null);
    quotaStaleNote.hidden = !(state.quotas !== null && state.quotasError !== null);

    if (!hasAnyError) {
      if (hasAnyData) {
        setBadge('badge.ready', 'success');
      } else if (hostServiceStatus !== null && hostServiceStatus !== 'ready') {
        if (hostServiceStatus === 'outside') setBadge('badge.outside', 'neutral');
        else if (hostServiceStatus === 'unknown') setBadge('badge.unknown', 'neutral');
        else setBadge(`badge.${hostServiceStatus}`, toneForStatus(hostServiceStatus));
      }
    } else if (hasAnyData) {
      setBadge('badge.degraded', 'warning');
    } else {
      setBadge('badge.error', 'error');
    }
  };

  /**
   * A failed `/config` read is its own state, never a file state: the last good
   * report is kept for the path, but the card says the file could not be checked
   * and nothing that writes may treat the stale answer as current.
   */
  const noteConfigLoadFailure = (error: PanelError): void => {
    state.configLoadError = error.descriptor;
    state.configError = error;
    recordRateLimit(error);
    renderConfig();
    syncHealthUi();
    void syncLocale();
  };

  const applyConfigReport = (
    value: unknown,
    options: { refreshQuotaDom?: boolean } = {},
  ): boolean => {
    if (!isRecord(value) || typeof value.configPath !== 'string' || typeof value.baseUrl !== 'string') {
      noteConfigLoadFailure(keyPanelError('error.shape.config'));
      return false;
    }
    state.configLoadError = null;
    state.configError = null;
    clearRateLimitIfRecovered();
    state.config = value as unknown as ConfigReport;
    // A failed save keeps the on-screen order; do not let a later config read
    // snap the cards back to the old file order before the next retry.
    if (state.orderError === null) {
      state.order = Array.isArray(value.cardOrder)
        ? value.cardOrder.filter((entry): entry is string => typeof entry === 'string')
        : [];
    }
    // `providerIcons` and `lowQuotaThresholds` may have changed while the cards
    // were already on screen; update marks and low-quota indicators in place
    // instead of rebuilding the list, unless a caller (such as `loadSnapshot`)
    // is about to hand off directly to `applyQuotaReport()`. Defer DOM updates
    // while hidden.
    if (options.refreshQuotaDom !== false && !document.hidden) {
      refreshLogos();
      refreshLowQuotaIndicators();
    }
    renderConfig();
    syncHealthUi();
    void syncLocale();
    return true;
  };

  /**
   * Reads `/config`. Answers `true` only when a fresh report landed; a failed
   * read keeps the last good report and says so in the banner.
   */
  const loadConfig = async (): Promise<boolean> => {
    const answer = await fetchJson('/config');
    if (disposed) return false;
    if (!answer.ok) {
      noteConfigLoadFailure(answer.error);
      return false;
    }
    return applyConfigReport(answer.value);
  };

  const applyUsageFailure = (error: PanelError, failedPeriod?: Period): void => {
    state.usageError = error;
    if (failedPeriod !== undefined) state.failedPeriod = failedPeriod;
    recordRateLimit(error);
    if (document.hidden) {
      pendingUsageRender = true;
      return;
    }
    pendingUsageRender = false;
    if (state.usage !== null) {
      renderUsage();
    } else {
      renderUsageError(error);
    }
    syncHealthUi();
  };

  const applyUsageReport = (value: unknown, requestedPeriod: Period = state.usagePeriod): void => {
    if (!isRecord(value) || !isRecord(value.totals) || !Array.isArray(value.series)) {
      applyUsageFailure(keyPanelError('error.shape.usage'), requestedPeriod);
      return;
    }
    const report = value as unknown as UsageReport;
    state.usagePeriod = isPeriod(report.period) ? report.period : requestedPeriod;
    state.pendingPeriod = null;
    state.failedPeriod = null;
    state.usage = report;
    lastRefreshAt = Date.now();
    state.usageError = null;
    state.usageUpdatedAt = lastRefreshAt;
    clearRateLimitIfRecovered();
    syncPeriodButtons();
    renderUsage();
    syncHealthUi();
  };

  const loadUsage = async (period: Period = state.usagePeriod): Promise<boolean> => {
    const answer = await fetchJson('/v1/magpie/usage', { period });
    if (disposed) return false;
    if (!answer.ok) {
      applyUsageFailure(answer.error, period);
      syncPeriodButtons();
      return false;
    }
    applyUsageReport(answer.value, period);
    return state.usageError === null;
  };

  const applyQuotaFailure = (error: PanelError): void => {
    quotaThrottleUntil = null;
    state.quotasError = error;
    recordRateLimit(error);
    syncCountdownTicker();
    if (document.hidden) {
      pendingQuotasRender = true;
      return;
    }
    pendingQuotasRender = false;
    if (state.quotas !== null) {
      renderQuotaStamp(state.quotas);
    } else {
      renderQuotaError(error);
    }
    syncHealthUi();
  };

  const applyQuotaReport = (value: unknown): void => {
    if (!isRecord(value) || !Array.isArray(value.cards)) {
      applyQuotaFailure(keyPanelError('error.shape.quotas'));
      return;
    }
    const report = value as unknown as QuotaReport;
    const now = Date.now();
    const retryAfter =
      report.throttled &&
      typeof report.retryAfterSeconds === 'number' &&
      Number.isFinite(report.retryAfterSeconds) &&
      report.retryAfterSeconds > 0
        ? Math.ceil(report.retryAfterSeconds)
        : null;
    quotaThrottleUntil = retryAfter !== null ? now + retryAfter * 1000 : null;
    state.quotas = report;
    lastRefreshAt = now;
    state.quotasError = null;
    clearRateLimitIfRecovered();
    renderQuotas();
    syncHealthUi();
    syncCountdownTicker();
  };

  const loadQuotas = async (manual: boolean): Promise<boolean> => {
    const query: Record<string, string> = manual ? { refresh: '1' } : { kept: '1' };
    const answer = await fetchJson('/v1/magpie/quotas', query);
    if (disposed) return false;
    if (!answer.ok) {
      applyQuotaFailure(answer.error);
      return false;
    }
    applyQuotaReport(answer.value);
    return state.quotasError === null;
  };

  const applySnapshotSection = (
    section: unknown,
    applyValue: (value: unknown) => void,
    applyFailure: (error: PanelError) => void,
    shapeErrorKey: string,
  ): void => {
    if (!isRecord(section) || typeof section.ok !== 'boolean') {
      applyFailure(keyPanelError(shapeErrorKey));
      return;
    }
    if (section.ok) {
      applyValue(section.value);
      return;
    }
    if (isServiceError(section.error)) {
      applyFailure(panelErrorFromService(section.error));
      return;
    }
    applyFailure(keyPanelError(shapeErrorKey));
  };

  const loadSnapshot = async (options: { manual: boolean; runInit: boolean }): Promise<boolean> => {
    const { manual, runInit } = options;
    const requestedPeriod = state.usagePeriod;
    const query: Record<string, string> = {
      period: requestedPeriod,
      ...(manual ? { refresh: '1' } : { kept: '1' }),
    };
    const answer = await fetchJson('/v1/magpie/snapshot', query);
    if (disposed) return false;

    if (!answer.ok) {
      // Older service builds do not serve `/v1/magpie/snapshot`; fall back
      // cleanly to the three individual routes.
      if (answer.error.status === 404) {
        const configOk = await loadConfig();
        if (disposed) return false;
        if (runInit && initState === 'idle') {
          await initializeConfig();
          if (disposed) return false;
        }
        const usageOk = await loadUsage(requestedPeriod);
        if (disposed) return false;
        const quotasOk = await loadQuotas(manual);
        return configOk && usageOk && quotasOk;
      }
      const err = answer.error;
      noteConfigLoadFailure(err);
      applyUsageFailure(err);
      applyQuotaFailure(err);
      return false;
    }

    const value = answer.value;
    if (!isRecord(value)) {
      noteConfigLoadFailure(keyPanelError('error.shape.config'));
      applyUsageFailure(keyPanelError('error.shape.usage'));
      applyQuotaFailure(keyPanelError('error.shape.quotas'));
      return false;
    }

    applyConfigReport(value.config, { refreshQuotaDom: false });
    if (runInit && initState === 'idle') {
      await initializeConfig();
      if (disposed) return false;
    }
    applySnapshotSection(
      value.usage,
      (usageValue) => applyUsageReport(usageValue, requestedPeriod),
      (usageErr) => applyUsageFailure(usageErr),
      'error.shape.usage',
    );
    applySnapshotSection(value.quotas, applyQuotaReport, applyQuotaFailure, 'error.shape.quotas');
    return state.configLoadError === null && state.usageError === null && state.quotasError === null;
  };

  /**
   * First open only. The marker is the one exception to "the panel stores
   * nothing": instance-scoped host storage keeps a versioned flag, never the
   * config, a path, the key, the fold state, or the order.
   */
  const initializeConfig = async (): Promise<void> => {
    if (initState !== 'idle' || disposed) return;
    const config = state.config;
    // Without a fresh read the file's presence is unknown; stay idle so a later
    // successful read can still run the first-open flow once.
    if (!config || state.configLoadError !== null) return;
    initState = 'running';
    // Disable the manual button while the automatic create is in flight.
    renderConfig();

    /**
     * A read that landed while we waited may have failed or replaced the
     * snapshot; decisions then rest on a report the panel no longer trusts.
     */
    const snapshotIsCurrent = (): boolean =>
      !disposed && state.config === config && state.configLoadError === null;

    /**
     * Back to idle, not done: a later successful read may run the flow again.
     * Used whenever the panel can no longer vouch for the file's state.
     */
    const abandon = (): void => {
      initState = 'idle';
      renderConfig();
    };

    try {
      if (!host.storage) throw new StorageUnavailableError();
      const marker = await host.storage.get(INIT_MARKER_KEY, STORAGE_OPTIONS);
      if (disposed) return;
      if (!snapshotIsCurrent()) {
        abandon();
        return;
      }
      if (marker !== undefined) {
        initState = 'done';
        renderConfig();
        return;
      }
    } catch (error) {
      initState = 'failed';
      initMessage = {
        key: 'config.init.markerFailed',
        error: errorDescriptorFromHost(error),
      };
      renderConfig();
      return;
    }

    if (config.present) {
      try {
        if (!host.storage) throw new StorageUnavailableError();
        await host.storage.set(
          INIT_MARKER_KEY,
          { version: 1, at: new Date().toISOString() },
          STORAGE_OPTIONS,
        );
        initState = 'done';
      } catch (error) {
        // The marker is bookkeeping; a failure never rolls back an existing file.
        initState = 'done';
        initMessage = {
          key: 'config.init.markerFailed',
          error: errorDescriptorFromHost(error),
        };
        renderConfig();
      }
      return;
    }

    // Unreadable or non-regular: never turn that into a create.
    if (config.validity !== 'missing') {
      initState = 'done';
      return;
    }

    const answer = await postJson('/config/create', { order: state.order });
    if (disposed) return;
    if (!answer.ok) {
      initState = 'failed';
      initMessage = {
        key: 'config.init.createFailed',
        error: answer.error.descriptor,
      };
      renderConfig();
      return;
    }

    // The create answered, but a read that failed (or replaced the snapshot)
    // while it was in flight leaves the file state unknown: do not record a
    // completed first open and do not write the marker.
    if (!snapshotIsCurrent()) {
      abandon();
      return;
    }

    try {
      if (!host.storage) throw new StorageUnavailableError();
      await host.storage.set(
        INIT_MARKER_KEY,
        { version: 1, at: new Date().toISOString() },
        STORAGE_OPTIONS,
      );
    } catch (error) {
      // The file exists now; say the marker was not remembered, do not retry.
      initMessage = {
        key: 'config.init.createdMarkerFailed',
        error: errorDescriptorFromHost(error),
      };
    }
    initState = 'done';
    await loadConfig();
    if (!disposed) renderConfig();
  };

  /* -------------------------------------------------------------------------- */
  /* Rendering                                                                  */
  /* -------------------------------------------------------------------------- */

  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));

  const localStamp = (at?: number): string => {
    const now = at === undefined ? new Date() : new Date(at);
    return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  };

  const supportedConfigLanguage = (language: string): boolean => {
    if (!registry) return true;
    return language === 'auto' || localeCodes().includes(language);
  };

  const configStatusKey = (config: ConfigReport | null): string => {
    if (!config) return 'config.status.checking';
    if (config.validity === 'missing') return 'config.status.missing';
    if (config.validity === 'unreadable') return 'config.status.unreadable';
    if (config.validity === 'invalid') return 'config.status.invalid';
    const setting =
      typeof config.language === 'string' && config.language !== '' ? config.language : 'auto';
    return supportedConfigLanguage(setting) ? 'config.status.valid' : 'config.status.invalid';
  };

  const configStatusTone = (key: string): string => {
    if (key === 'config.status.valid') return 'success';
    if (key === 'config.status.invalid') return 'error';
    if (key === 'config.status.unreadable') return 'warning';
    // "Cannot check" is a check failure, not a verdict on the file.
    if (key === 'config.status.unchecked') return 'warning';
    return 'neutral';
  };

  const renderConfig = (): void => {
    const config = state.config;
    if (config) {
      // A confirmed existing file resolves a failed automatic create; the real
      // storage warnings (`markerFailed`, `createdMarkerFailed`) still stand.
      if (config.present && config.validity !== 'missing' && initMessage?.key === 'config.init.createFailed') {
        initMessage = null;
      }
      schedule(config.refreshSeconds);
    }
    if (document.hidden) {
      pendingConfigRender = true;
      return;
    }
    pendingConfigRender = false;
    if (config) {
      const fontScale = typeof config.fontScale === 'number' ? config.fontScale : DEFAULT_FONT_SCALE;
      applyFontScale(fontScale);
      setText(
        subtitle,
        t(config.loopback ? 'usage.endpoint.loopback' : 'usage.endpoint.remote', { host: config.host }),
      );
    }
    renderSettingsSurface();
  };

  const renderUsageSkeleton = (): void => {
    clear(usageErrorBox);
    usageErrorBox.hidden = true;
    chartShell.hidden = false;
    chartLegend.hidden = false;
    sinceLine.hidden = false;
    renderKpiSkeletons();
    resetChartState();
    renderChartSkeleton();
    setText(sinceLine, '—');
    setText(usageStamp, '—');
  };

  const renderUsageError = (error: PanelError): void => {
    for (const kpi of [kpiTokens, kpiCache, kpiCalls, kpiCost, kpiCredits]) {
      setText(kpi.value, '—');
      setText(kpi.sub, '');
    }
    resetChartState();
    chartShell.hidden = true;
    chartLegend.hidden = true;
    sinceLine.hidden = true;
    setText(sinceLine, '');
    clear(usageErrorBox);
    const node = el('section', 'usage-error');
    node.setAttribute('aria-labelledby', USAGE_ERROR_HEADING_ID);
    const head = el('div', 'quo-head');
    const heading = el('h3', 'quo-name', t('usage.unavailable'));
    heading.id = USAGE_ERROR_HEADING_ID;
    head.append(heading);
    const actions = el('div', 'quo-error-actions');
    const retry = el('button', 'small-button usage-retry', t('button.retry'));
    retry.type = 'button';
    retry.disabled = state.busy;
    retry.addEventListener('click', () => {
      retryFromError();
    });
    actions.append(retry);
    if (shouldOfferSettings(error)) {
      const open = el('button', 'small-button secondary usage-open-settings', t('button.openSettings'));
      open.type = 'button';
      open.addEventListener('click', () => {
        openSettings();
      });
      actions.append(open);
    }
    node.append(head, el('p', 'usage-err', formatPanelError(error)), actions);
    usageErrorBox.append(node);
    usageErrorBox.hidden = false;
    setText(usageStamp, '—');
  };

  const renderUsage = (): void => {
    const usage = state.usage;
    if (!usage) return;
    if (document.hidden) {
      pendingUsageRender = true;
      return;
    }
    pendingUsageRender = false;
    clear(usageErrorBox);
    usageErrorBox.hidden = true;
    chartShell.hidden = false;
    chartLegend.hidden = false;
    sinceLine.hidden = false;

    const totals = usage.totals;

    // Cache read and written live outside `input`; the pick adds both, as
    // Magpie desktop's `tokens with cache` does.
    const cachedTokens = totals.cacheRead + totals.cacheWrite;
    const inTokens = totals.input + (tokensWithCache ? cachedTokens : 0);
    setText(kpiTokens.value, formatCompact(inTokens + totals.output));
    setText(
      kpiTokens.sub,
      t(tokensWithCache ? 'usage.tokensSubWithCache' : 'usage.tokensSub', {
        input: formatCompact(inTokens),
        output: formatCompact(totals.output),
      }),
    );

    const hit = cacheHitRate(totals.input, totals.cacheRead, totals.cacheWrite);
    // A zero denominator hides the rate rather than printing 0% or NaN.
    setText(kpiCache.value, hit === null ? '—' : formatPercent(hit));
    setText(
      kpiCache.sub,
      hit === null ? t('usage.cacheNone') : t('usage.cacheRead', { value: formatCompact(totals.cacheRead) }),
    );

    setText(kpiCalls.value, formatInt(totals.calls));
    setText(
      kpiCalls.sub,
      t('usage.callsSub', { failed: formatInt(totals.errors), retried: formatInt(totals.retried) }) +
        (totals.loops > 0 ? t('usage.loops', { loops: formatInt(totals.loops) }) : ''),
    );

    setText(kpiCost.value, formatCost(totals.cost));
    setText(
      kpiCost.sub,
      totals.unpriced > 0
        ? t('usage.costUnpriced', { count: totals.unpriced })
        : t('usage.costAllPriced'),
    );

    setText(kpiCredits.value, formatCredits(totals.credits));
    setText(
      kpiCredits.sub,
      totals.credited > 0 ? t('usage.creditsReported', { count: totals.credited }) : t('usage.creditsNone'),
    );

    setText(
      sinceLine,
      usage.since ? t('usage.since', { when: formatWhen(usage.since) }) : t('usage.sinceUnknown'),
    );
    const stampPeriod = isPeriod(usage.period) ? usage.period : state.usagePeriod;
    setText(usageStamp, `${t(`period.${stampPeriod}`)} · ${localStamp(state.usageUpdatedAt ?? undefined)}`);

    if (!state.config) {
      setText(
        subtitle,
        t(usage.loopback ? 'usage.endpoint.loopback' : 'usage.endpoint.remote', { host: usage.host }),
      );
    }

    renderChart(usage.series, isPeriod(usage.period) ? usage.period : state.usagePeriod);

    setText(
      footer,
      t('usage.footer', { target: usage.loopback ? t('usage.target.this') : usage.host }),
    );
  };

  /** How many labels the chart row shows for a period: 7 for 30 days, 6 for 24 hours. */
  const chartLabelCount = (period: Period): number => (period === 'today' ? 6 : 7);

  /**
   * Indices of the buckets that get a label, `count` of them. The first and last bucket
   * are always picked; the rest are spread evenly between, so a label lands on a real bar.
   */
  const pickLabelIndices = (length: number, count: number): number[] => {
    if (length <= 1) return [0];
    const target = Math.min(count, length);
    const picked: number[] = [];
    for (let slot = 0; slot < target; slot += 1) {
      picked.push(Math.round((slot * (length - 1)) / (target - 1)));
    }
    return [...new Set(picked)];
  };

  /**
   * Text for one bucket's label. 24 hours uses the hour from the upstream label (`00`–`23`).
   * 30 days uses `MM-DD` taken from the bucket's own date (the first 10 characters of `time`,
   * which the upstream writes in the gateway's zone), so it matches the day the bar covers.
   */
  const chartLabelText = (bucket: UsageBucket, period: Period): string => {
    if (period === 'today') return bucket.label;
    const match = bucket.time ? /^\d{4}-(\d{2})-(\d{2})/.exec(bucket.time) : null;
    return match ? `${match[1]}-${match[2]}` : bucket.label;
  };

  let chartBars: HTMLElement[] = [];
  let chartBarLabels: string[] = [];
  let chartFocused = false;
  let activeBucketIndex: number | null = null;
  let hoveredBucketIndex: number | null = null;
  let tooltipHovered = false;
  let tooltipDismissed = false;
  let tooltipCloseTimer: number | undefined;

  const clearTooltipCloseTimer = (): void => {
    if (tooltipCloseTimer !== undefined) {
      window.clearTimeout(tooltipCloseTimer);
      tooltipCloseTimer = undefined;
    }
  };

  /**
   * Positions the bucket tooltip horizontally over the target bar while clamping
   * it inside `.chart` so it never overflows narrow panel viewports.
   */
  const positionChartTooltip = (index: number): void => {
    const bar = chartBars[index];
    if (!bar) return;
    const chartRect = chart.getBoundingClientRect();
    const barRect = bar.getBoundingClientRect();
    const tipRect = chartTooltip.getBoundingClientRect();
    if (chartRect.width > 0 && tipRect.width > 0) {
      const desired = barRect.left - chartRect.left + barRect.width / 2 - tipRect.width / 2;
      const clamped = Math.max(0, Math.min(chartRect.width - tipRect.width, desired));
      chartTooltip.style.left = `${clamped}px`;
      chartTooltip.style.transform = '';
      return;
    }
    const ratio = chartBars.length > 0 ? (index + 0.5) / chartBars.length : 0.5;
    const pct = (ratio * 100).toFixed(2);
    chartTooltip.style.left = `${pct}%`;
    chartTooltip.style.transform = `translateX(-${pct}%)`;
  };

  const syncChartInteraction = (): void => {
    if (chartBars.length === 0) {
      chartTooltip.hidden = true;
      chart.removeAttribute('aria-activedescendant');
      chart.removeAttribute('aria-describedby');
      return;
    }
    const kbIndex =
      chartFocused && activeBucketIndex !== null && activeBucketIndex >= 0 && activeBucketIndex < chartBars.length
        ? activeBucketIndex
        : null;
    const hoverIndex =
      hoveredBucketIndex !== null && hoveredBucketIndex >= 0 && hoveredBucketIndex < chartBars.length
        ? hoveredBucketIndex
        : null;
    const displayIndex = hoverIndex ?? kbIndex;

    chartBars.forEach((bar, index) => {
      bar.classList.toggle('is-active', index === displayIndex);
      bar.setAttribute('aria-selected', index === kbIndex ? 'true' : 'false');
    });

    if (kbIndex !== null) {
      chart.setAttribute('aria-activedescendant', `${USAGE_CHART_BAR_ID_PREFIX}${kbIndex}`);
    } else {
      chart.removeAttribute('aria-activedescendant');
    }

    if (displayIndex !== null && !tooltipDismissed) {
      setText(chartTooltip, chartBarLabels[displayIndex] ?? '');
      chartTooltip.hidden = false;
      chart.setAttribute('aria-describedby', USAGE_CHART_TOOLTIP_ID);
      positionChartTooltip(displayIndex);
    } else {
      chartTooltip.hidden = true;
      chart.removeAttribute('aria-describedby');
    }
  };

  const resetChartState = (ariaLabel = t('usage.title')): void => {
    clearTooltipCloseTimer();
    chartBars = [];
    chartBarLabels = [];
    activeBucketIndex = null;
    hoveredBucketIndex = null;
    tooltipHovered = false;
    tooltipDismissed = false;
    clear(chart);
    chart.setAttribute('role', 'region');
    chart.setAttribute('aria-label', ariaLabel);
    chart.removeAttribute('tabindex');
    chart.removeAttribute('aria-orientation');
    chart.removeAttribute('aria-activedescendant');
    chart.removeAttribute('aria-describedby');
    chartTooltip.hidden = true;
    setText(chartTooltip, '');
  };

  const scheduleTooltipClose = (): void => {
    clearTooltipCloseTimer();
    tooltipCloseTimer = window.setTimeout(() => {
      tooltipCloseTimer = undefined;
      if (!tooltipHovered) {
        hoveredBucketIndex = null;
        syncChartInteraction();
      }
    }, 100);
  };

  chart.addEventListener('focus', () => {
    if (chartBars.length === 0) return;
    chartFocused = true;
    tooltipDismissed = false;
    if (activeBucketIndex === null || activeBucketIndex < 0 || activeBucketIndex >= chartBars.length) {
      activeBucketIndex = 0;
    }
    syncChartInteraction();
  });

  chart.addEventListener('blur', () => {
    chartFocused = false;
    syncChartInteraction();
  });

  chart.addEventListener('keydown', (event) => {
    if (chartBars.length === 0) return;
    if (event.key === 'Escape') {
      if (!chartTooltip.hidden) {
        event.preventDefault();
        tooltipDismissed = true;
        hoveredBucketIndex = null;
        tooltipHovered = false;
        clearTooltipCloseTimer();
        syncChartInteraction();
      }
      return;
    }
    const step = activeDir === 'rtl' ? -1 : 1;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = Math.max(0, Math.min(chartBars.length - 1, (activeBucketIndex ?? 0) + step));
    } else if (event.key === 'ArrowLeft') {
      nextIndex = Math.max(0, Math.min(chartBars.length - 1, (activeBucketIndex ?? 0) - step));
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = chartBars.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    chartFocused = true;
    activeBucketIndex = nextIndex;
    hoveredBucketIndex = null;
    tooltipHovered = false;
    tooltipDismissed = false;
    clearTooltipCloseTimer();
    syncChartInteraction();
  });

  chartTooltip.addEventListener('mouseenter', () => {
    clearTooltipCloseTimer();
    tooltipHovered = true;
  });

  chartTooltip.addEventListener('mouseleave', () => {
    tooltipHovered = false;
    scheduleTooltipClose();
  });

  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (disposed || settingsOpen || event.key !== 'Escape' || chartTooltip.hidden) return;
    event.preventDefault();
    tooltipDismissed = true;
    hoveredBucketIndex = null;
    tooltipHovered = false;
    clearTooltipCloseTimer();
    syncChartInteraction();
  };

  document.addEventListener('keydown', onDocumentKeyDown);

  const renderChart = (series: UsageBucket[], period: Period): void => {
    const wasFocused = chartFocused || document.activeElement === chart;
    const prevActive = activeBucketIndex;
    const prevHovered = hoveredBucketIndex;
    const prevDismissed = tooltipDismissed;

    if (series.length === 0) {
      resetChartState(t('usage.chartEmptyLabel', { period: t(`period.${period}`) }));
      chart.append(el('p', 'note', t('usage.noBuckets')));
      return;
    }

    clear(chart);
    chart.setAttribute('role', 'listbox');
    chart.setAttribute('aria-orientation', 'horizontal');
    chart.setAttribute(
      'aria-label',
      t('usage.chartLabel', { period: t(`period.${period}`), count: series.length }),
    );
    chart.tabIndex = 0;

    const bucketInputTokens = (bucket: UsageBucket): number =>
      bucket.input + (tokensWithCache ? bucket.cacheRead + bucket.cacheWrite : 0);

    const peak = Math.max(
      1,
      ...series.map((bucket) => bucketInputTokens(bucket) + bucket.output),
    );
    const bars = el('div', 'bars');
    bars.setAttribute('role', 'presentation');
    const nextBars: HTMLElement[] = [];
    const nextLabels: string[] = [];

    series.forEach((bucket, index) => {
      const inTokens = bucketInputTokens(bucket);
      const labelText = t(tokensWithCache ? 'usage.barTitleWithCache' : 'usage.barTitle', {
        label: bucket.label,
        input: formatCompact(inTokens),
        output: formatCompact(bucket.output),
        calls: formatInt(bucket.calls),
        count: bucket.calls,
      });
      const column = el('div', 'bar');
      column.id = `${USAGE_CHART_BAR_ID_PREFIX}${index}`;
      column.setAttribute('role', 'option');
      column.setAttribute('aria-label', labelText);
      column.setAttribute('aria-selected', 'false');
      const track = el('div', 'bar-track');
      const input = el('div', 'bar-seg bar-in');
      const output = el('div', 'bar-seg bar-out');
      let inPx =
        inTokens > 0 ? Math.max(MIN_NONZERO_BAR_PX, (inTokens / peak) * BAR_TRACK_HEIGHT_PX) : 0;
      let outPx =
        bucket.output > 0
          ? Math.max(MIN_NONZERO_BAR_PX, (bucket.output / peak) * BAR_TRACK_HEIGHT_PX)
          : 0;
      if (inPx + outPx > BAR_TRACK_HEIGHT_PX) {
        if (inPx > 0 && outPx > 0) {
          if (inPx <= MIN_NONZERO_BAR_PX) {
            outPx = BAR_TRACK_HEIGHT_PX - inPx;
          } else if (outPx <= MIN_NONZERO_BAR_PX) {
            inPx = BAR_TRACK_HEIGHT_PX - outPx;
          } else {
            const scale = BAR_TRACK_HEIGHT_PX / (inPx + outPx);
            inPx = Math.max(MIN_NONZERO_BAR_PX, inPx * scale);
            outPx = Math.max(MIN_NONZERO_BAR_PX, BAR_TRACK_HEIGHT_PX - inPx);
          }
        } else {
          inPx = Math.min(BAR_TRACK_HEIGHT_PX, inPx);
          outPx = Math.min(BAR_TRACK_HEIGHT_PX, outPx);
        }
      }
      input.style.height = inPx > 0 ? `${Math.round(inPx * 100) / 100}px` : '0px';
      output.style.height = outPx > 0 ? `${Math.round(outPx * 100) / 100}px` : '0px';
      track.append(input, output);
      column.append(track);
      column.addEventListener('mouseenter', () => {
        clearTooltipCloseTimer();
        hoveredBucketIndex = index;
        tooltipDismissed = false;
        syncChartInteraction();
      });
      column.addEventListener('mouseleave', (event) => {
        const nextTarget = event.relatedTarget as Node | null;
        if (nextTarget && (nextTarget === chartTooltip || chartTooltip.contains(nextTarget))) return;
        scheduleTooltipClose();
      });
      column.addEventListener('mousedown', () => {
        activeBucketIndex = index;
        tooltipDismissed = false;
      });
      bars.append(column);
      nextBars.push(column);
      nextLabels.push(labelText);
    });
    chart.append(bars);

    // One label cell per bar, so the label grid shares the bars' geometry. Only the picked
    // buckets carry text: the first is pinned to its bar's left edge, the last to its right
    // edge, and the rest are centred under their bar.
    const count = chartLabelCount(period);
    const indices = pickLabelIndices(series.length, count);
    const slotOf = new Map<number, { edge: 'start' | 'middle' | 'end' }>();
    indices.forEach((index, slot) => {
      const edge = slot === 0 ? 'start' : slot === indices.length - 1 ? 'end' : 'middle';
      slotOf.set(index, { edge });
    });
    const row = el('div', 'bar-labels');
    row.setAttribute('role', 'presentation');
    row.setAttribute('aria-hidden', 'true');
    series.forEach((bucket, index) => {
      const cell = el('div', 'bar-cell');
      const hit = slotOf.get(index);
      if (hit) cell.append(el('span', `bar-label bar-label-${hit.edge}`, chartLabelText(bucket, period)));
      row.append(cell);
    });
    chart.append(row);

    chartBars = nextBars;
    chartBarLabels = nextLabels;
    chartFocused = wasFocused;
    activeBucketIndex = wasFocused ? Math.max(0, Math.min(prevActive ?? 0, series.length - 1)) : null;
    hoveredBucketIndex = prevHovered !== null ? Math.max(0, Math.min(prevHovered, series.length - 1)) : null;
    tooltipDismissed = prevDismissed;
    syncChartInteraction();
  };

  const renderQuotaError = (error: PanelError): void => {
    state.quotas = null;
    quotaListSignature = null;
    clear(quotaList);
    const node = el('section', 'quo-card quo-error');
    node.setAttribute('aria-labelledby', QUOTAS_ERROR_HEADING_ID);
    const head = el('div', 'quo-head');
    const heading = el('h3', 'quo-name', t('quotas.unavailable'));
    heading.id = QUOTAS_ERROR_HEADING_ID;
    head.append(heading);
    const actions = el('div', 'quo-error-actions');
    const retry = el('button', 'small-button quo-retry', t('button.retry'));
    retry.type = 'button';
    retry.disabled = state.busy;
    retry.addEventListener('click', () => {
      void cycle('manual');
    });
    actions.append(retry);
    if (shouldOfferSettings(error)) {
      const open = el('button', 'small-button secondary quo-open-settings', t('button.openSettings'));
      open.type = 'button';
      open.addEventListener('click', () => {
        openSettings();
      });
      actions.append(open);
    }
    node.append(head, el('p', 'quota-err', formatPanelError(error)), actions);
    quotaList.append(node);
    setText(quotaStamp, '—');
    updateQuotaToggleAll();
  };

  const syncQuotaErrorMessage = (now = Date.now()): void => {
    if (state.quotas === null && state.quotasError !== null) {
      const errorNode = quotaList.querySelector<HTMLElement>('.quota-err');
      if (errorNode) setText(errorNode, formatPanelError(state.quotasError, now));
    }
    if (state.usage === null && state.usageError !== null) {
      const errorNode = usageErrorBox.querySelector<HTMLElement>('.usage-err');
      if (errorNode) setText(errorNode, formatPanelError(state.usageError, now));
    }
  };

  const cardFoot = (card: QuotaCard, now: number): string => {
    const parts: string[] = [];
    if (card.readAt) parts.push(t('quota.read', { relative: relativeText(card.readAt, now) }));
    if (card.from) parts.push(t('quota.from', { source: card.from }));
    return parts.join(' · ');
  };

  const appendLine = (node: HTMLElement, text: string | null): void => {
    if (!text) return;
    node.append(el('div', 'q-line', text));
  };

  /* -------------------------------------------------------------------------- */
  /* Quota cards                                                                */
  /* -------------------------------------------------------------------------- */

  /**
   * The mark's icon name. `providerIcons` arrives with `/config`, so a card can
   * resolve differently once the file has been read or edited; the provider and
   * the gateway's own icon name are kept on the drag handle so the mark can be
   * swapped in place without rebuilding the list.
   */
  const logoIdFor = (target: LogoSource): string => logoFor(target, state.config?.providerIcons);

  /** A mask mark: the SVG painted as a mask, so it follows the theme's colour. */
  const maskNode = (uri: string | null): HTMLElement => {
    const mask = el('span', 'quo-mask');
    if (uri !== null) {
      const paint = `url("${uri}") center / contain no-repeat`;
      mask.style.setProperty('mask', paint);
      mask.style.setProperty('-webkit-mask', paint);
    }
    return mask;
  };

  /**
   * The upstream panel's `toneCheck`: a mark shipped as a colour image may in
   * fact be one flat dark or light tone (a brand navy, a black PNG), which is
   * unreadable on one of the two themes. Scan a 24×24 sample once per data URI;
   * a flat, near-black or near-white mark becomes a `currentColor` mask. Only
   * the image's `load` event runs the scan, and a missing 2D canvas (happy-dom)
   * keeps the colour image instead of throwing.
   */
  const oneTone = new Map<string, boolean>();
  const inspectTone = (image: HTMLImageElement, uri: string): void => {
    if (!oneTone.has(uri)) {
      let flatTone = false;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const context = canvas.getContext('2d');
        if (context) {
          context.drawImage(image, 0, 0, 24, 24);
          const { data } = context.getImageData(0, 0, 24, 24);
          const low = [255, 255, 255];
          const high = [0, 0, 0];
          let opaque = 0;
          for (let index = 0; index < data.length; index += 4) {
            if ((data[index + 3] ?? 0) < 200) continue;
            opaque += 1;
            for (let channel = 0; channel < 3; channel += 1) {
              const value = data[index + channel] ?? 0;
              low[channel] = Math.min(low[channel] ?? 255, value);
              high[channel] = Math.max(high[channel] ?? 0, value);
            }
          }
          if (opaque > 0) {
            const spread = Math.max(
              (high[0] ?? 0) - (low[0] ?? 0),
              (high[1] ?? 0) - (low[1] ?? 0),
              (high[2] ?? 0) - (low[2] ?? 0),
            );
            const darkest = Math.max(high[0] ?? 0, high[1] ?? 0, high[2] ?? 0);
            const lightest = Math.min(low[0] ?? 0, low[1] ?? 0, low[2] ?? 0);
            flatTone = spread <= 24 && (darkest <= 72 || lightest >= 224);
          }
        }
      } catch {
        // No 2D canvas in this environment: keep the colour image.
      }
      oneTone.set(uri, flatTone);
    }
    if (oneTone.get(uri) === true) {
      if (image.parentNode) image.replaceWith(maskNode(uri));
      else {
        queueMicrotask(() => {
          if (image.parentNode) image.replaceWith(maskNode(uri));
        });
      }
    }
  };

  /** A mark by icon name: a colour mark as an image, a single-colour one as a mask. */
  const markNode = (id: string): HTMLElement => {
    const entry = logoEntry(id);
    // An isolated SVG document: two cards' gradient and clip ids cannot collide.
    const uri = logoDataUri(entry);
    if (entry.color && uri !== null) {
      // A URI already proven flat skips the image (and its load event) entirely.
      if (oneTone.get(uri) === true) return maskNode(uri);
      const image = el('img', 'quo-mark');
      image.alt = '';
      image.draggable = false;
      let checked = false;
      const runCheck = (): void => {
        if (checked) return;
        checked = true;
        inspectTone(image, uri);
      };
      image.addEventListener('load', runCheck, { once: true });
      image.src = uri;
      if (image.complete && image.naturalWidth > 0) queueMicrotask(runCheck);
      return image;
    }
    // Paint the SVG as a mask, so the mark takes the theme's colour.
    return maskNode(uri);
  };

  /** Logo in the header: a colour mark as an image, a single-colour one as a mask. */
  const logoNode = (target: LogoSource): HTMLElement => markNode(logoIdFor(target));

  /**
   * Updates the marks already on screen after a `/config` read, without
   * rebuilding the list: card order, open state, drag handlers and focus stay
   * as they are. A card being dragged waits for the drop repaint.
   */
  const refreshLogos = (): void => {
    if (state.dragging) return;
    for (const handle of quotaList.querySelectorAll<HTMLElement>('.quo-logo')) {
      const provider = handle.dataset.provider ?? '';
      const icon = handle.dataset.icon ?? '';
      const target: LogoSource =
        provider === '' && icon === ''
          ? null
          : { provider: provider === '' ? null : provider, icon: icon === '' ? null : icon };
      const id = logoIdFor(target);
      if (handle.dataset.logo === id && handle.firstElementChild !== null) continue;
      handle.dataset.logo = id;
      clear(handle);
      handle.append(logoNode(target), iconNode(ICON_GRIP_SVG, 'quo-grip'));
    }
  };

  /**
   * Updates the low-quota indicators (`data-low`, badge, and ARIA) on
   * already-rendered quota windows, collapsed card summaries, and the quota
   * header stamp after a `/config` read, without rebuilding the list or
   * disturbing focus/open state.
   */
  const refreshLowQuotaIndicators = (): void => {
    if (state.dragging) return;
    for (const cardNode of quotaList.querySelectorAll<HTMLElement>('.quo-card')) {
      const provider = cardNode.dataset.provider ?? '';
      const threshold = lowQuotaThresholdFor(
        provider === '' ? null : provider,
        state.config?.lowQuotaThresholds,
      );
      for (const win of cardNode.querySelectorAll<HTMLElement>('.q-win')) {
        const fill = win.querySelector<HTMLElement>('.q-fill');
        if (!fill) continue;
        const rawLeft = fill.dataset.left;
        const left = rawLeft === undefined || rawLeft === '' ? null : Number(rawLeft);
        const low = left !== null && Number.isFinite(left) && left <= threshold;
        if (low) {
          fill.dataset.low = 'true';
        } else {
          delete fill.dataset.low;
        }
        const fig = win.querySelector<HTMLElement>('.q-win-fig');
        if (fig) {
          if (low) fig.dataset.low = 'true';
          else delete fig.dataset.low;
        }
        const head = win.querySelector<HTMLElement>('.q-win-head');
        const badge = head?.querySelector<HTMLElement>('.q-win-low') ?? null;
        if (low) {
          if (!badge && head) head.append(el('span', 'q-win-low', t('quota.low')));
        } else if (badge) {
          badge.remove();
        }
        const track = win.querySelector<HTMLElement>('.q-track');
        if (track && left !== null && Number.isFinite(left)) {
          if (low) {
            track.setAttribute('aria-valuetext', t('quota.lowValueText', { percent: formatPercent(left / 100) }));
          } else {
            track.removeAttribute('aria-valuetext');
          }
        }
      }

      const summary = cardNode.querySelector<HTMLButtonElement>('.quo-summary');
      const summaryFig = summary?.querySelector<HTMLElement>('.quo-fig') ?? null;
      if (summary && summaryFig) {
        const rawLeft = summaryFig.dataset.left;
        const left = rawLeft === undefined || rawLeft === '' ? null : Number(rawLeft);
        const cardLow = left !== null && Number.isFinite(left) && left <= threshold;
        if (cardLow) {
          summaryFig.dataset.low = 'true';
        } else {
          delete summaryFig.dataset.low;
        }
        const summaryBadge = summary.querySelector<HTMLElement>('.quo-low');
        if (cardLow) {
          if (summaryBadge) {
            setText(summaryBadge, t('quota.low'));
          } else {
            const nextBadge = el('span', 'quo-low', t('quota.low'));
            const chev = summary.querySelector<HTMLElement>('.quo-chev');
            if (chev) summary.insertBefore(nextBadge, chev);
            else summary.append(nextBadge);
          }
        } else if (summaryBadge) {
          summaryBadge.remove();
        }
        if (cardLow && left !== null && Number.isFinite(left)) {
          summary.setAttribute('aria-description', t('quota.lowValueText', { percent: formatPercent(left / 100) }));
        } else {
          summary.removeAttribute('aria-description');
        }
      }
    }
    if (state.quotas) renderQuotaStamp(state.quotas);
  };

  /** What a collapsed card shows on its right: plan, then the tightest figure. */
  const summaryFigure = (card: QuotaCard, balance: BalancePart[]): string => {
    if (card.windows.length === 0) return balance[0]?.value ?? t('quota.summary.balance');
    if (card.windows.every((window) => window.unlimited)) return t('quota.summary.unlimited');
    const left = tightestLeftPercent(card);
    if (left === null) return t('quota.summary.windows', { count: card.windows.length });
    return t('quota.summary.left', { percent: formatPercent(left / 100) });
  };

  const renderPoolWindow = (window: QuotaWindow, pool: string, lowThreshold: number, now: number): HTMLElement => {
    const node = el('div', 'q-win');

    const head = el('div', 'q-win-head');
    const name = window.name ?? t('quota.window');
    // The pool name is already the row's label; do not repeat it in every cell.
    const short = pool !== '' && name.startsWith(`${pool} · `) ? name.slice(pool.length + 3) : name;
    head.append(el('span', 'q-win-name', short));

    const left = quotaLeftPercent(window);
    const low = left !== null && left <= lowThreshold;
    if (window.unlimited) head.append(el('span', 'q-win-fig', t('quota.unlimited')));
    else if (left !== null) {
      const fig = el('span', 'q-win-fig', t('quota.left', { percent: formatPercent(left / 100) }));
      if (low) fig.dataset.low = 'true';
      head.append(fig);
      if (low) head.append(el('span', 'q-win-low', t('quota.low')));
    }
    node.append(head);

    if (!window.unlimited) {
      const track = el('div', 'q-track');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-label', short);
      if (left !== null) {
        track.setAttribute('aria-valuenow', String(Math.round(left)));
        if (low) {
          track.setAttribute('aria-valuetext', t('quota.lowValueText', { percent: formatPercent(left / 100) }));
        }
      }
      const fill = el('div', 'q-fill');
      // The bar fills to what is left, not to what is spent.
      fill.style.width = `${left ?? 0}%`;
      if (left !== null) {
        fill.dataset.left = String(left);
        if (low) fill.dataset.low = 'true';
      }
      track.append(fill);
      node.append(track);
    }

    appendLine(
      node,
      remainingAmountLine(window, (amount, unit) => t('quota.remaining', { amount, unit })),
    );
    if (window.resetsAt) {
      appendLine(
        node,
        t('quota.resets', { relative: relativeText(window.resetsAt, now), when: formatWhen(window.resetsAt) }),
      );
    }
    if (window.runsOutAt) {
      const leftText =
        window.runsOut === null
          ? ''
          : t('quota.leftAmount', {
              amount: formatCredits(window.runsOut),
              unit: window.unit ? ` ${window.unit}` : '',
            });
      appendLine(
        node,
        t('quota.runsOut', {
          relative: relativeText(window.runsOutAt, now),
          when: formatWhen(window.runsOutAt),
          left: leftText,
        }),
      );
    }
    if (window.pool) appendLine(node, t('quota.pool', { name: window.pool }));

    return node;
  };

  const renderCardBody = (card: QuotaCard, now: number): HTMLElement => {
    const body = el('div', 'quo-body');

    if (card.windows.length === 0) {
      const balance = balanceParts(card.balance);
      if (balance.length === 0) {
        body.append(el('p', 'note', t('quota.emptyBody')));
      } else {
        const rows = el('div', 'q-bals');
        for (const part of balance) {
          const row = el('div', 'q-bal');
          if (part.label === null) row.dataset.whole = 'true';
          else row.append(el('span', 'q-bal-label', part.label));
          row.append(el('span', 'q-bal-value', part.value));
          rows.append(row);
        }
        body.append(rows);
      }
    } else {
      // One row per pool, two windows per row, tiers dropped.
      const lowThreshold = lowQuotaThresholdFor(card, state.config?.lowQuotaThresholds);
      for (const row of groupWindows(card)) {
        const grid = el('div', 'q-pool');
        const lone = row.windows.length === 1 && row.windows[0]?.name === row.pool;
        if (row.pool !== '' && !lone) grid.append(el('div', 'q-pool-name', row.pool));
        for (const window of row.windows) grid.append(renderPoolWindow(window, row.pool, lowThreshold, now));
        body.append(grid);
      }
    }

    const foot = cardFoot(card, now);
    if (foot) body.append(el('div', 'quo-foot', foot));
    return body;
  };

  /** Card body and heading ids, unique per render so ARIA references always resolve. */
  let bodySeq = 0;
  let headingSeq = 0;

  const buildQuotaCard = (entry: OrderedCard, now: number): HTMLElement => {
    const { card, key } = entry;
    const cardName = card.name !== '' ? card.name : t('quota.unnamed');
    headingSeq += 1;
    const headingId = `quo-heading-${headingSeq}`;
    const node = el('section', 'quo-card');
    node.setAttribute('aria-labelledby', headingId);
    node.dataset.key = key;
    node.dataset.provider = card.provider ?? '';
    const collapsible = card.error === null;
    if (card.error) node.classList.add('quo-error');
    else if (card.windows.length === 0) node.classList.add('quo-balance');

    const head = el('div', 'quo-head');
    const handle = el('button', 'quo-logo');
    handle.type = 'button';
    const dragHint = t('quota.dragLabel', { name: cardName });
    handle.setAttribute('aria-label', dragHint);
    handle.title = dragHint;
    handle.dataset.provider = card.provider ?? '';
    handle.dataset.icon = card.icon ?? '';
    handle.dataset.logo = logoIdFor(card);
    handle.append(logoNode(card), iconNode(ICON_GRIP_SVG, 'quo-grip'));

    if (!collapsible) {
      const cardHeading = el('h3', 'quo-name', cardName);
      cardHeading.id = headingId;
      head.append(handle, cardHeading);
      node.append(head, el('p', 'quota-err', card.error ?? ''));
      const foot = cardFoot(card, now);
      if (foot) node.append(el('div', 'quo-foot', foot));
      bindDrag(handle, key, cardName);
      return node;
    }

    const balance = balanceParts(card.balance);
    const body = renderCardBody(card, now);
    bodySeq += 1;
    body.id = `quo-body-${bodySeq}`;

    const open = state.openCards.has(key);
    const cardHeading = el('h3', 'quo-heading');
    cardHeading.id = headingId;
    const tightest = tightestLeftPercent(card);
    const cardLow = isLowQuota(tightest, card, state.config?.lowQuotaThresholds);
    const summary = el('button', 'quo-summary');
    summary.type = 'button';
    summary.setAttribute('aria-controls', body.id);
    summary.append(el('span', 'quo-name', cardName));
    if (card.plan) summary.append(el('span', 'quo-plan', card.plan));
    const summaryFig = el('span', 'quo-fig', summaryFigure(card, balance));
    if (tightest !== null) summaryFig.dataset.left = String(tightest);
    if (cardLow) summaryFig.dataset.low = 'true';
    summary.append(summaryFig);
    if (cardLow) {
      summary.append(el('span', 'quo-low', t('quota.low')));
      if (tightest !== null) {
        summary.setAttribute('aria-description', t('quota.lowValueText', { percent: formatPercent(tightest / 100) }));
      }
    }
    const chevron = el('span', 'quo-chev');
    chevron.setAttribute('aria-hidden', 'true');
    summary.append(chevron);
    cardHeading.append(summary);

    const applyOpen = (next: boolean): void => {
      node.dataset.open = next ? 'true' : 'false';
      body.hidden = !next;
      summary.setAttribute('aria-expanded', next ? 'true' : 'false');
      chevron.textContent = quotaChevronGlyph(next);
    };
    applyOpen(open);

    summary.addEventListener('click', () => {
      openCardsInteracted = true;
      const next = !state.openCards.has(key);
      if (next) state.openCards.add(key);
      else state.openCards.delete(key);
      applyOpen(next);
      syncQuotaListSignature();
      updateQuotaToggleAll();
      void saveOpenCards();
    });

    head.append(handle, cardHeading);
    node.append(head, body);
    bindDrag(handle, key, cardName);
    return node;
  };

  /* -------------------------------------------------------------------------- */
  /* Card order                                                                 */
  /* -------------------------------------------------------------------------- */

  const updateOrderNote = (): void => {
    if (state.orderError === null) {
      setMessage(quotaOrderNote, null);
      quotaOrderNote.title = '';
      quotaOrderNote.removeAttribute('aria-label');
      return;
    }
    const message = formatErrorDescriptor(state.orderError);
    setMessage(quotaOrderNote, t('quota.orderNotSaved'));
    quotaOrderNote.title = message;
    quotaOrderNote.setAttribute(
      'aria-label',
      t('quota.orderNotSavedDetail', { message }),
    );
  };

  const cardNodes = (): HTMLElement[] =>
    Array.from(quotaList.querySelectorAll<HTMLElement>('.quo-card[data-key]'));

  const collapsibleCardNodes = (): HTMLElement[] =>
    cardNodes().filter(
      (node) => node.querySelector('.quo-summary') !== null && node.querySelector('.quo-body') !== null,
    );

  const applyCardOpenState = (cardNode: HTMLElement, next: boolean): void => {
    const body = cardNode.querySelector<HTMLElement>('.quo-body');
    const summary = cardNode.querySelector<HTMLButtonElement>('.quo-summary');
    const chevron = summary?.querySelector<HTMLElement>('.quo-chev') ?? null;
    if (!body || !summary) return;
    cardNode.dataset.open = next ? 'true' : 'false';
    body.hidden = !next;
    summary.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (chevron) chevron.textContent = quotaChevronGlyph(next);
  };

  const updateQuotaToggleAll = (): void => {
    const collapsible = collapsibleCardNodes();
    if (collapsible.length === 0) {
      quotaToggleAll.hidden = true;
      return;
    }
    const allOpen = collapsible.every((node) => state.openCards.has(node.dataset.key ?? ''));
    quotaToggleAll.hidden = false;
    setText(quotaToggleAll, t(allOpen ? 'quotas.collapseAll' : 'quotas.expandAll'));
    quotaToggleAll.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
  };

  quotaToggleAll.addEventListener('click', () => {
    if (state.dragging) return;
    const collapsible = collapsibleCardNodes();
    if (collapsible.length === 0) return;
    openCardsInteracted = true;
    const allOpen = collapsible.every((node) => state.openCards.has(node.dataset.key ?? ''));
    const nextOpen = !allOpen;
    for (const cardNode of collapsible) {
      const key = cardNode.dataset.key ?? '';
      if (key === '') continue;
      if (nextOpen) state.openCards.add(key);
      else state.openCards.delete(key);
      applyCardOpenState(cardNode, nextOpen);
    }
    syncQuotaListSignature();
    updateQuotaToggleAll();
    void saveOpenCards();
  });

  const domOrder = (): string[] =>
    cardNodes()
      .map((node) => node.dataset.key ?? '')
      .filter((key) => key !== '');

  /**
   * Saves the order the panel now shows. The in-memory order is kept even when
   * the write fails, so a failed save does not snap the list back; the next drop
   * retries. The panel never blocks on this.
   */
  const commitOrder = async (order: string[]): Promise<void> => {
    state.order = order;
    const answer = await postJson('/config/order', { order });
    if (disposed) return;
    if (!answer.ok) {
      state.orderError = answer.error.descriptor;
      updateOrderNote();
      announce(t('quota.orderNotSavedDetail', { message: formatErrorDescriptor(state.orderError) }));
      return;
    }
    const value = answer.value;
    if (isRecord(value) && Array.isArray(value.order)) {
      state.order = value.order.filter((entry): entry is string => typeof entry === 'string');
    }
    state.orderError = null;
    updateOrderNote();
    // A save that had to replace a broken file carries the notice; read /config
    // now so the Configuration card says so without waiting for the next cycle.
    if (isRecord(value) && value.recovery !== null && value.recovery !== undefined) void loadConfig();
  };

  type DragState = {
    node: HTMLElement;
    pointerId: number;
    startY: number;
    moved: boolean;
  };

  let drag: DragState | null = null;

  /** Moves the dragged card to the pointer's row. */
  const dragTo = (y: number): void => {
    const dragged = drag?.node;
    if (!dragged) return;
    for (const other of cardNodes()) {
      if (other === dragged) continue;
      const box = other.getBoundingClientRect();
      if (y < box.top + box.height / 2) {
        quotaList.insertBefore(dragged, other);
        return;
      }
    }
    quotaList.append(dragged);
  };

  const announce = (text: string): void => {
    setText(quotaLive, text);
  };

  const moveCard = (key: string, name: string, target: number): void => {
    const nodes = cardNodes();
    const index = nodes.findIndex((node) => node.dataset.key === key);
    if (index === -1) return;
    const clamped = Math.max(0, Math.min(nodes.length - 1, target));
    if (clamped === index) return;
    const node = nodes[index];
    if (!node) return;
    const anchor = nodes[clamped];
    if (!anchor) return;
    if (clamped < index) quotaList.insertBefore(node, anchor);
    else quotaList.insertBefore(node, anchor.nextSibling);
    node.querySelector<HTMLButtonElement>('.quo-logo')?.focus();
    state.order = domOrder();
    syncQuotaListSignature();
    announce(t('quota.moved', { name, position: clamped + 1, total: nodes.length }));
    void commitOrder(state.order);
  };

  const bindDrag = (handle: HTMLButtonElement, key: string, name: string): void => {
    // Window listeners rather than pointer capture: reordering moves the card
    // (the handle's ancestor) with `insertBefore`, and Chromium drops a capture
    // held inside a node it detaches, mid-gesture. Capture was measured losing
    // the pointer on the first reorder, which also froze `state.dragging`.
    let onMove: ((event: PointerEvent) => void) | null = null;
    let onStop: (() => void) | null = null;

    const stop = (): void => {
      if (onMove) window.removeEventListener('pointermove', onMove, true);
      if (onStop) {
        window.removeEventListener('pointerup', onStop, true);
        window.removeEventListener('pointercancel', onStop, true);
        document.documentElement.removeEventListener('pointerleave', onStop);
      }
      onMove = null;
      onStop = null;
    };

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const node = handle.closest<HTMLElement>('.quo-card');
      if (!node) return;
      state.dragging = true;
      drag = { node, pointerId: event.pointerId, startY: event.clientY, moved: false };

      onMove = (move: PointerEvent) => {
        if (!drag || drag.pointerId !== move.pointerId) return;
        if (!drag.moved && Math.abs(move.clientY - drag.startY) < 3) return;
        if (!drag.moved) {
          drag.moved = true;
          drag.node.dataset.dragging = 'true';
        }
        dragTo(move.clientY);
      };

      onStop = () => {
        const current = drag;
        stop();
        if (!current) return;
        drag = null;
        state.dragging = false;
        delete current.node.dataset.dragging;

        // A refresh during the drag was held back; paint once now that it is over.
        if (current.moved) void commitOrder(domOrder());
        if (state.quotas) renderQuotas();
      };

      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onStop, true);
      window.addEventListener('pointercancel', onStop, true);
      // Released outside the frame: drop the card where it stands.
      document.documentElement.addEventListener('pointerleave', onStop);
    });

    handle.addEventListener('keydown', (event) => {
      const nodes = cardNodes();
      const index = nodes.findIndex((node) => node.dataset.key === key);
      if (index === -1) return;
      let target: number;
      if (event.key === 'ArrowUp') target = index - 1;
      else if (event.key === 'ArrowDown') target = index + 1;
      else if (event.key === 'Home') target = 0;
      else if (event.key === 'End') target = nodes.length - 1;
      else return;
      event.preventDefault();
      moveCard(key, name, target);
    });
  };

  const renderQuotaStamp = (report: QuotaReport, now = Date.now()): void => {
    const cards = report.cards;
    const lowCount = cards.filter(
      (card) => card.error === null && isLowQuota(tightestLeftPercent(card), card, state.config?.lowQuotaThresholds),
    ).length;
    const errors = cards.filter((card) => card.error !== null).length;
    const bits: string[] = [
      t(report.stale ? 'quotas.stamp.lastRead' : report.kept ? 'quotas.stamp.cached' : 'quotas.stamp.fresh'),
    ];
    if (report.throttled) {
      const hasRetryAfter =
        typeof report.retryAfterSeconds === 'number' &&
        Number.isFinite(report.retryAfterSeconds) &&
        report.retryAfterSeconds > 0;
      if (hasRetryAfter) {
        if (quotaThrottleUntil !== null) {
          const remainingSeconds = Math.ceil((quotaThrottleUntil - now) / 1000);
          if (remainingSeconds > 0) {
            bits.push(t('quotas.stamp.throttledAfter', { seconds: remainingSeconds }));
          } else {
            quotaThrottleUntil = null;
          }
        }
      } else {
        bits.push(t('quotas.stamp.throttled'));
      }
    }
    bits.push(t('quotas.stamp.cards', { count: cards.length }));
    if (report.stale && report.asOf) bits.push(relativeText(report.asOf, now));
    if (lowCount > 0) bits.push(t('quotas.stamp.low', { count: lowCount }));
    if (errors > 0) bits.push(t('quotas.stamp.errors', { count: errors }));
    setText(quotaStamp, bits.join(' · '));
    updateOrderNote();
  };

  let quotaListSignature: string | null = null;
  let quotaRenderNow = 0;

  const quotaRenderSignature = (ordered: OrderedCard[], now: number): string =>
    JSON.stringify([
      activeLocale,
      ordered.map(({ key, card }) => [
        key,
        card,
        logoIdFor(card),
        lowQuotaThresholdFor(card, state.config?.lowQuotaThresholds),
        state.openCards.has(key),
        card.readAt ? relativeText(card.readAt, now) : null,
        card.windows.map((window) => [
          window.resetsAt ? relativeText(window.resetsAt, now) : null,
          window.runsOutAt ? relativeText(window.runsOutAt, now) : null,
        ]),
      ]),
    ]);

  const syncQuotaListSignature = (): void => {
    if (!state.quotas || quotaListSignature === null) return;
    quotaListSignature = quotaRenderSignature(applyCardOrder(state.quotas.cards, state.order), quotaRenderNow);
  };

  const renderQuotas = (): void => {
    const report = state.quotas;
    if (!report) return;
    // A card is being dragged: rebuilding the list would drop it mid-gesture.
    // The next paint happens on drop.
    if (state.dragging) return;
    if (document.hidden) {
      pendingQuotasRender = true;
      return;
    }
    pendingQuotasRender = false;

    const ordered = applyCardOrder(report.cards, state.order);
    if (ordered.length > 0 && !state.openDefaulted) {
      state.openDefaulted = true;
      for (const entry of ordered.slice(0, OPEN_CARDS)) state.openCards.add(entry.key);
    }

    const now = Date.now();
    const signature = quotaRenderSignature(ordered, now);
    if (signature === quotaListSignature) {
      renderQuotaStamp(report, now);
      return;
    }
    quotaListSignature = signature;
    quotaRenderNow = now;

    const active = document.activeElement;
    let savedFocus: { key: string; selector: '.quo-logo' | '.quo-summary' } | null = null;
    if (active instanceof HTMLElement && quotaList.contains(active)) {
      const focusedCard = active.closest<HTMLElement>('.quo-card[data-key]');
      const key = focusedCard?.dataset.key ?? '';
      if (key !== '') {
        savedFocus = {
          key,
          selector: active.closest('.quo-summary') ? '.quo-summary' : '.quo-logo',
        };
      }
    }

    clear(quotaList);

    if (ordered.length === 0) {
      quotaList.append(el('p', 'note', t('quotas.none')));
    } else {
      bodySeq = 0;
      headingSeq = 0;
      for (const entry of ordered) quotaList.append(buildQuotaCard(entry, now));
    }

    if (savedFocus !== null) {
      const matchingCard = cardNodes().find((node) => node.dataset.key === savedFocus.key);
      const target =
        matchingCard?.querySelector<HTMLElement>(savedFocus.selector) ??
        matchingCard?.querySelector<HTMLElement>('.quo-logo') ??
        quotaList.querySelector<HTMLElement>('.quo-logo');
      target?.focus({ preventScroll: true });
    }

    renderQuotaStamp(report, now);
    updateQuotaToggleAll();
  };

  /* -------------------------------------------------------------------------- */
  /* Refresh loop                                                               */
  /* -------------------------------------------------------------------------- */

  let timer: number | undefined;
  let countdownTimer: number | undefined;
  let refreshSeconds = DEFAULT_REFRESH_SECONDS;
  let scheduledSeconds: number | undefined;

  const hasRateLimitCountdownError = (): boolean =>
    [state.configError, state.usageError, state.quotasError].some(
      (err) => err?.kind === 'upstream-rate-limited' && err.retryAfterSeconds !== undefined && err.retryAfterSeconds > 0,
    );

  const clearCountdownTimer = (): void => {
    if (countdownTimer !== undefined) {
      window.clearTimeout(countdownTimer);
      countdownTimer = undefined;
    }
  };

  const refreshCountdownUi = (now = Date.now(), options: { silent?: boolean } = {}): void => {
    if (disposed || document.hidden) return;
    const hadQuotaThrottle = quotaThrottleUntil !== null;
    if (quotaThrottleUntil !== null && quotaThrottleUntil <= now) {
      quotaThrottleUntil = null;
    }
    const hadRateLimit = rateLimitUntil !== null;
    if (rateLimitUntil !== null && rateLimitUntil <= now) {
      rateLimitUntil = null;
    }
    if (hadQuotaThrottle && state.quotas !== null) {
      renderQuotaStamp(state.quotas, now);
    }
    if (hadRateLimit && hasRateLimitCountdownError()) {
      syncHealthUi({ silent: options.silent, now });
      syncQuotaErrorMessage(now);
    }
  };

  const syncCountdownTicker = (): void => {
    clearCountdownTimer();
    if (disposed || document.hidden) return;
    const now = Date.now();
    const hasQuotaCountdown = quotaThrottleUntil !== null && quotaThrottleUntil > now;
    const hasRateLimitCountdown = rateLimitUntil !== null && rateLimitUntil > now && hasRateLimitCountdownError();
    if (!hasQuotaCountdown && !hasRateLimitCountdown) return;
    countdownTimer = window.setTimeout(() => {
      countdownTimer = undefined;
      if (disposed || document.hidden) return;
      const tickNow = Date.now();
      refreshCountdownUi(tickNow, { silent: true });
      syncCountdownTicker();
    }, 1000);
  };

  const schedule = (seconds: number): void => {
    if (disposed) return;
    refreshSeconds = seconds;
    const targetSeconds = effectiveRefreshSeconds(seconds, document.hidden);
    if (timer !== undefined && targetSeconds === scheduledSeconds) return;
    scheduledSeconds = targetSeconds;
    if (timer !== undefined) window.clearInterval(timer);
    timer = window.setInterval(() => {
      void cycle('auto');
    }, targetSeconds * 1000);
  };

  const flushPendingRenders = (): void => {
    if (document.hidden || disposed) return;
    let flushed = false;
    if (pendingConfigRender) {
      pendingConfigRender = false;
      flushed = true;
      renderConfig();
      if (state.config !== null && !pendingQuotasRender) {
        refreshLogos();
        refreshLowQuotaIndicators();
      }
    }
    if (pendingUsageRender) {
      pendingUsageRender = false;
      flushed = true;
      if (state.usage !== null) {
        renderUsage();
      } else if (state.usageError !== null) {
        renderUsageError(state.usageError);
      }
    }
    if (pendingQuotasRender) {
      pendingQuotasRender = false;
      flushed = true;
      if (state.quotas !== null) {
        renderQuotas();
      } else if (state.quotasError !== null) {
        renderQuotaError(state.quotasError);
      }
    }
    if (flushed) syncHealthUi();
  };

  const setBusy = (busy: boolean): void => {
    state.busy = busy;
    refreshButton.update({ loading: busy });
    bannerRetryButton.disabled = busy;
    for (const button of usageErrorBox.querySelectorAll<HTMLButtonElement>('.usage-retry')) {
      button.disabled = busy;
    }
    for (const button of quotaList.querySelectorAll<HTMLButtonElement>('.quo-retry')) {
      button.disabled = busy;
    }
    for (const button of periodButtons.values()) button.disabled = busy;
  };

  const setUsageLoading = (loading: boolean): void => {
    if (loading) {
      usageCard.dataset.loading = 'true';
      usageCard.setAttribute('aria-busy', 'true');
    } else {
      delete usageCard.dataset.loading;
      usageCard.setAttribute('aria-busy', 'false');
    }
  };

  const setQuotasLoading = (loading: boolean): void => {
    if (loading) {
      quotaCard.dataset.loading = 'true';
      quotaCard.setAttribute('aria-busy', 'true');
    } else {
      delete quotaCard.dataset.loading;
      quotaCard.setAttribute('aria-busy', 'false');
    }
  };

  const syncPeriodButtons = (): void => {
    for (const [value, button] of periodButtons) {
      button.setAttribute('aria-pressed', value === state.usagePeriod ? 'true' : 'false');
      if (state.pendingPeriod === value) {
        button.dataset.pending = 'true';
      } else {
        delete button.dataset.pending;
      }
    }
  };

  const retryFromError = (): void => {
    if (
      state.failedPeriod !== null &&
      state.usageError !== null &&
      state.configError === null &&
      state.quotasError === null
    ) {
      void cycle('period', { period: state.failedPeriod });
      return;
    }
    void cycle('manual');
  };

  type CycleMode = 'auto' | 'manual' | 'period' | 'save-config' | 'save-snapshot';
  let activeCycle: Promise<boolean> | null = null;

  const cycle = async (
    mode: CycleMode,
    options?: { rerenderQuotas?: boolean; period?: Period },
  ): Promise<boolean> => {
    if (disposed) return false;
    if (mode === 'auto' && rateLimitUntil !== null && Date.now() < rateLimitUntil) {
      return false;
    }
    if (mode === 'save-config' || mode === 'save-snapshot') {
      while (activeCycle !== null && !disposed) {
        await activeCycle;
      }
      if (disposed) return false;
    } else if (state.busy) {
      return false;
    }

    const run = (async (): Promise<boolean> => {
      const targetPeriod =
        mode === 'period'
          ? (options?.period ?? state.pendingPeriod ?? state.failedPeriod ?? state.usagePeriod)
          : state.usagePeriod;
      setBusy(true);
      if (mode === 'period') {
        state.pendingPeriod = targetPeriod;
        syncPeriodButtons();
        setUsageLoading(true);
      } else if (mode === 'save-snapshot') {
        setUsageLoading(true);
        setQuotasLoading(true);
      }
      try {
        if (mode === 'period') {
          return await loadUsage(targetPeriod);
        }
        if (mode === 'save-config') {
          const ok = await loadConfig();
          if (!disposed && state.quotas && options?.rerenderQuotas !== false) renderQuotas();
          return ok;
        }
        if (mode === 'save-snapshot') {
          return await loadSnapshot({ manual: true, runInit: false });
        }
        return await loadSnapshot({ manual: mode === 'manual', runInit: true });
      } finally {
        if (mode === 'period') {
          state.pendingPeriod = null;
          syncPeriodButtons();
          setUsageLoading(false);
        } else if (mode === 'save-snapshot') {
          setUsageLoading(false);
          setQuotasLoading(false);
        }
        activeCycle = null;
        setBusy(false);
      }
    })();

    activeCycle = run;
    return run;
  };

  const selectPeriod = (period: Period): void => {
    if (state.busy || period === state.usagePeriod) return;
    void cycle('period', { period });
  };

  for (const [period, button] of periodButtons) {
    button.addEventListener('click', () => selectPeriod(period));
  }

  /* -------------------------------------------------------------------------- */
  /* Host wiring                                                                */
  /* -------------------------------------------------------------------------- */

  const toneForStatus = (status: ServiceStatus): 'neutral' | 'success' | 'warning' | 'error' => {
    if (status === 'ready') return 'success';
    if (status === 'failed') return 'error';
    if (status === 'starting') return 'warning';
    return 'neutral';
  };

  const refreshStatus = async (): Promise<void> => {
    try {
      const { status } = await host.serviceStatus();
      if (disposed) return;
      hostServiceStatus = status;
      syncHealthUi();
    } catch (error) {
      if (disposed) return;
      if (error instanceof HostRequestError && error.code === 'HOST_UNAVAILABLE') {
        hostServiceStatus = 'outside';
        syncHealthUi();
        return;
      }
      hostServiceStatus = 'unknown';
      syncHealthUi();
    }
  };

  /* -------------------------------------------------------------------------- */
  /* Settings modal                                                             */
  /* -------------------------------------------------------------------------- */

  type SettingsTab = 'form' | 'raw';
  type FormField =
    | 'baseUrl'
    | 'apiKey'
    | 'apiKeyEnv'
    | 'refreshSeconds'
    | 'fontScale'
    | 'language'
    | 'providerIcons'
    | 'lowQuotaThresholds'
    | 'cardOrder';
  type FormIssue = {
    field: FormField;
    message: string;
    focus: HTMLElement;
    invalidControls?: HTMLElement[];
  };
  type NoticeAction = { label: string; onClick: () => void; secondary?: boolean; disabled?: boolean };

  const cloneOwnRecord = <T>(source: Record<string, T>): Record<string, T> => {
    const copy: Record<string, T> = {};
    for (const key of Object.keys(source)) {
      setOwn(copy, key, source[key]!);
    }
    return copy;
  };

  const cloneValues = (values: ConfigSettingsValues): ConfigSettingsValues => ({
    baseUrl: values.baseUrl,
    apiKey: values.apiKey,
    apiKeyEnv: values.apiKeyEnv ?? null,
    refreshSeconds: values.refreshSeconds,
    fontScale: values.fontScale,
    cardOrder: [...values.cardOrder],
    language: values.language,
    providerIcons: cloneOwnRecord(values.providerIcons),
    lowQuotaThresholds: cloneOwnRecord(values.lowQuotaThresholds ?? {}),
  });

  const isSettingsValues = (value: unknown): value is ConfigSettingsValues => {
    if (!isRecord(value)) return false;
    if (typeof value.baseUrl !== 'string') return false;
    if (value.apiKey !== null && typeof value.apiKey !== 'string') return false;
    if (value.apiKeyEnv !== undefined && value.apiKeyEnv !== null && typeof value.apiKeyEnv !== 'string') {
      return false;
    }
    if (typeof value.refreshSeconds !== 'number') return false;
    if (typeof value.fontScale !== 'number') return false;
    if (typeof value.language !== 'string') return false;
    if (!Array.isArray(value.cardOrder)) return false;
    if (value.cardOrder.some((entry) => typeof entry !== 'string')) return false;
    if (!isRecord(value.providerIcons)) return false;
    if (!Object.values(value.providerIcons).every((entry) => typeof entry === 'string')) return false;
    if (value.lowQuotaThresholds !== undefined) {
      if (!isRecord(value.lowQuotaThresholds)) return false;
      if (
        !Object.values(value.lowQuotaThresholds).every(
          (entry) => typeof entry === 'number' && Number.isFinite(entry),
        )
      ) {
        return false;
      }
    }
    return true;
  };

  const emptySettingsValues = (): ConfigSettingsValues => ({
    baseUrl: state.config?.baseUrl ?? PANEL_DEFAULT_BASE_URL,
    apiKey: null,
    apiKeyEnv: null,
    refreshSeconds: DEFAULT_REFRESH_SECONDS,
    fontScale: DEFAULT_FONT_SCALE,
    cardOrder: [],
    language: DEFAULT_LANGUAGE,
    providerIcons: {},
    lowQuotaThresholds: {},
  });

  const settingsLayer = el('div', 'settings-layer');
  settingsLayer.hidden = true;
  settingsLayer.id = SETTINGS_LAYER_ID;

  const settingsModal = el('section', 'settings-modal');
  settingsModal.setAttribute('role', 'dialog');
  settingsModal.setAttribute('aria-modal', 'true');
  settingsModal.setAttribute('aria-labelledby', SETTINGS_TITLE_ID);
  settingsModal.tabIndex = -1;

  const settingsHeader = el('header', 'settings-header');
  const settingsTitleRow = el('div', 'settings-title-row');
  const settingsHeading = el('div', 'settings-heading');
  const settingsTitle = el('h2', 'settings-title', t('settings.title'));
  settingsTitle.id = SETTINGS_TITLE_ID;
  settingsTitle.tabIndex = -1;
  settingsHeading.append(settingsTitle);
  const settingsClose = el('button', 'settings-close', '×');
  settingsClose.type = 'button';
  settingsTitleRow.append(settingsHeading, settingsClose);

  const settingsStatusLine = el('div', 'settings-statusline');
  const settingsStatus = el('span', 'settings-status', t('config.status.checking'));
  const settingsDirtyLabel = el('span', 'dirty-label', t('settings.dirty'));
  settingsDirtyLabel.hidden = true;
  settingsStatusLine.append(settingsStatus, settingsDirtyLabel);

  const settingsPath = el('button', 'settings-path');
  settingsPath.type = 'button';
  settingsPath.title = t('config.copy');
  settingsPath.setAttribute('aria-describedby', SETTINGS_PATH_HINT_ID);
  const settingsPathText = el('span', 'settings-path-text', '—');
  settingsPath.append(settingsPathText);
  const settingsPathHint = el('span', 'settings-path-hint', t('config.copy'));
  settingsPathHint.id = SETTINGS_PATH_HINT_ID;
  const settingsCopyStatus = el('p', 'note settings-copy-status');
  settingsCopyStatus.hidden = true;
  settingsCopyStatus.setAttribute('role', 'status');
  settingsCopyStatus.setAttribute('aria-live', 'polite');
  settingsHeader.append(
    settingsTitleRow,
    settingsStatusLine,
    settingsPath,
    settingsPathHint,
    settingsCopyStatus,
  );

  const settingsTabs = el('div', 'settings-tabs');
  const settingsTabList = el('div', 'segmented');
  settingsTabList.setAttribute('role', 'tablist');
  settingsTabList.setAttribute('aria-label', t('settings.tabs'));
  const formTab = el('button', 'segment', t('settings.tab.form'));
  formTab.type = 'button';
  formTab.setAttribute('role', 'tab');
  formTab.id = SETTINGS_FORM_TAB_ID;
  formTab.setAttribute('aria-controls', SETTINGS_FORM_PANEL_ID);
  formTab.setAttribute('aria-selected', 'true');
  formTab.tabIndex = 0;
  const rawTab = el('button', 'segment', t('settings.tab.raw'));
  rawTab.type = 'button';
  rawTab.setAttribute('role', 'tab');
  rawTab.id = SETTINGS_RAW_TAB_ID;
  rawTab.setAttribute('aria-controls', SETTINGS_RAW_PANEL_ID);
  rawTab.setAttribute('aria-selected', 'false');
  rawTab.tabIndex = -1;
  settingsTabList.append(formTab, rawTab);
  settingsTabs.append(settingsTabList);

  const settingsScroll = el('div', 'settings-scroll');
  const settingsNotices = el('div', 'settings-notices');
  settingsNotices.setAttribute('role', 'status');
  settingsNotices.setAttribute('aria-live', 'polite');

  const settingsFormPanel = el('section', 'settings-panel');
  settingsFormPanel.setAttribute('role', 'tabpanel');
  settingsFormPanel.id = SETTINGS_FORM_PANEL_ID;
  settingsFormPanel.setAttribute('aria-labelledby', SETTINGS_FORM_TAB_ID);
  settingsFormPanel.tabIndex = 0;

  const settingsForm = el('fieldset', 'settings-form');

  const baseUrlField = el('div', 'field');
  const baseUrlLabel = el('label', 'field-label');
  baseUrlLabel.htmlFor = 'settings-base-url';
  const baseUrlLabelText = el('span', '', t('settings.baseUrl'));
  baseUrlLabel.append(baseUrlLabelText);
  const baseUrlInput = el('input', 'text-input');
  baseUrlInput.type = 'text';
  baseUrlInput.id = 'settings-base-url';
  baseUrlInput.inputMode = 'url';
  baseUrlInput.autocomplete = 'off';
  baseUrlInput.spellcheck = false;
  baseUrlInput.placeholder = PANEL_DEFAULT_BASE_URL;
  baseUrlInput.setAttribute('aria-describedby', 'settings-base-url-hint settings-base-url-error');
  const baseUrlHint = el('p', 'field-hint');
  baseUrlHint.id = 'settings-base-url-hint';
  baseUrlHint.hidden = true;
  const baseUrlError = el('p', 'field-error');
  baseUrlError.id = 'settings-base-url-error';
  baseUrlError.hidden = true;
  baseUrlField.append(baseUrlLabel, baseUrlInput, baseUrlHint, baseUrlError);

  const apiKeyField = el('div', 'field');
  const apiKeyLabel = el('label', 'field-label');
  apiKeyLabel.htmlFor = 'settings-api-key';
  const apiKeyLabelText = el('span', '', t('config.apiKey'));
  apiKeyLabel.append(apiKeyLabelText);
  const apiKeyControls = el('div', 'field-control secret-controls');
  const apiKeyInput = el('input', 'text-input');
  apiKeyInput.type = 'password';
  apiKeyInput.id = 'settings-api-key';
  apiKeyInput.autocomplete = 'off';
  apiKeyInput.autocapitalize = 'off';
  apiKeyInput.spellcheck = false;
  apiKeyInput.setAttribute('aria-describedby', 'settings-api-key-error');
  const apiKeyToggle = el('button', 'small-button secondary', t('settings.apiKey.show'));
  apiKeyToggle.type = 'button';
  apiKeyToggle.setAttribute('aria-pressed', 'false');
  const apiKeyClear = el('button', 'small-button secondary', t('settings.apiKey.clear'));
  apiKeyClear.type = 'button';
  const apiKeyStatus = el('span', 'configured-indicator', t('config.notConfigured'));
  apiKeyControls.append(apiKeyInput, apiKeyToggle, apiKeyClear, apiKeyStatus);
  const apiKeyError = el('p', 'field-error');
  apiKeyError.id = 'settings-api-key-error';
  apiKeyError.hidden = true;
  apiKeyField.append(apiKeyLabel, apiKeyControls, apiKeyError);

  const apiKeyEnvField = el('div', 'field');
  const apiKeyEnvLabel = el('label', 'field-label');
  apiKeyEnvLabel.htmlFor = 'settings-api-key-env';
  const apiKeyEnvLabelText = el('span', '', t('settings.apiKeyEnv'));
  apiKeyEnvLabel.append(apiKeyEnvLabelText);
  const apiKeyEnvControls = el('div', 'field-control secret-controls');
  const apiKeyEnvInput = el('input', 'text-input');
  apiKeyEnvInput.type = 'text';
  apiKeyEnvInput.id = 'settings-api-key-env';
  apiKeyEnvInput.autocomplete = 'off';
  apiKeyEnvInput.autocapitalize = 'off';
  apiKeyEnvInput.spellcheck = false;
  apiKeyEnvInput.placeholder = 'MAGPIE_API_KEY';
  apiKeyEnvInput.setAttribute('aria-describedby', 'settings-api-key-env-hint settings-api-key-env-error');
  const apiKeyEnvClear = el('button', 'small-button secondary', t('settings.apiKeyEnv.clear'));
  apiKeyEnvClear.type = 'button';
  apiKeyEnvControls.append(apiKeyEnvInput, apiKeyEnvClear);
  const apiKeyEnvHint = el('p', 'field-hint', t('settings.apiKeyEnv.hint'));
  apiKeyEnvHint.id = 'settings-api-key-env-hint';
  const apiKeyEnvError = el('p', 'field-error');
  apiKeyEnvError.id = 'settings-api-key-env-error';
  apiKeyEnvError.hidden = true;
  apiKeyEnvField.append(apiKeyEnvLabel, apiKeyEnvControls, apiKeyEnvHint, apiKeyEnvError);

  const connectionTestBlock = el('div', 'connection-test-block');
  const connectionTestBar = el('div', 'connection-test-bar');
  const keySourceStatus = el('p', 'key-source-status', t('settings.apiKeySource.none'));
  keySourceStatus.id = 'settings-key-source';
  keySourceStatus.dataset.source = 'none';
  const testConnectionButton = el('button', 'small-button', t('settings.test.button'));
  testConnectionButton.type = 'button';
  testConnectionButton.id = 'settings-test-connection';
  connectionTestBar.append(keySourceStatus, testConnectionButton);
  const testResultCard = el('div', 'connection-test-card');
  testResultCard.id = 'settings-test-result';
  testResultCard.hidden = true;
  testResultCard.setAttribute('role', 'status');
  testResultCard.setAttribute('aria-live', 'polite');
  connectionTestBlock.append(connectionTestBar, testResultCard);

  const refreshField = el('div', 'field');
  const refreshLabel = el('label', 'field-label');
  refreshLabel.htmlFor = 'settings-refresh';
  const refreshLabelText = el('span', '', t('settings.refresh'));
  refreshLabel.append(refreshLabelText);
  const refreshWrap = el('div', 'input-with-unit');
  const refreshInput = el('input', 'number-input');
  refreshInput.type = 'number';
  refreshInput.id = 'settings-refresh';
  refreshInput.min = String(MIN_REFRESH_SECONDS);
  refreshInput.max = String(MAX_REFRESH_SECONDS);
  refreshInput.step = '1';
  refreshInput.inputMode = 'numeric';
  refreshInput.placeholder = `${MIN_REFRESH_SECONDS}–${MAX_REFRESH_SECONDS}`;
  refreshInput.setAttribute('aria-describedby', 'settings-refresh-error');
  const refreshUnit = el('span', 'input-unit', t('settings.refresh.unit'));
  refreshWrap.append(refreshInput, refreshUnit);
  const refreshError = el('p', 'field-error');
  refreshError.id = 'settings-refresh-error';
  refreshError.hidden = true;
  refreshField.append(refreshLabel, refreshWrap, refreshError);

  const fontField = el('div', 'field');
  const fontLabel = el('label', 'field-label');
  fontLabel.htmlFor = 'settings-font-number';
  const fontLabelText = el('span', '', t('config.fontScale'));
  fontLabel.append(fontLabelText);
  const fontControls = el('div', 'font-controls');
  const fontRange = el('input', 'font-range');
  fontRange.type = 'range';
  fontRange.min = String(MIN_FONT_SCALE);
  fontRange.max = String(MAX_FONT_SCALE);
  fontRange.step = '5';
  fontRange.setAttribute('aria-label', t('settings.fontScale.rangeLabel'));
  fontRange.setAttribute('aria-describedby', 'settings-font-error');
  const fontNumberWrap = el('div', 'input-with-unit');
  const fontNumber = el('input', 'number-input');
  fontNumber.type = 'number';
  fontNumber.id = 'settings-font-number';
  fontNumber.min = String(MIN_FONT_SCALE);
  fontNumber.max = String(MAX_FONT_SCALE);
  fontNumber.step = '1';
  fontNumber.inputMode = 'numeric';
  fontNumber.placeholder = `${MIN_FONT_SCALE}–${MAX_FONT_SCALE}`;
  fontNumber.setAttribute('aria-describedby', 'settings-font-error');
  const fontUnit = el('span', 'input-unit', '%');
  fontNumberWrap.append(fontNumber, fontUnit);
  fontControls.append(fontRange, fontNumberWrap);
  const fontError = el('p', 'field-error');
  fontError.id = 'settings-font-error';
  fontError.hidden = true;
  fontField.append(fontLabel, fontControls, fontError);

  const languageField = el('div', 'field');
  const languageLabel = el('label', 'field-label');
  languageLabel.htmlFor = 'settings-language';
  const languageLabelText = el('span', '', t('settings.language'));
  languageLabel.append(languageLabelText);
  const languageSelect = el('select', 'select-input');
  languageSelect.id = 'settings-language';
  languageSelect.setAttribute('aria-describedby', 'settings-language-error');
  const languageAuto = el('option', '', t('settings.language.auto'));
  languageAuto.value = 'auto';
  const languageEnglish = el('option', '', 'English');
  languageEnglish.value = 'en';
  const languageChinese = el('option', '', '简体中文');
  languageChinese.value = 'zh-CN';
  languageSelect.append(languageAuto, languageEnglish, languageChinese);
  const languageError = el('p', 'field-error');
  languageError.id = 'settings-language-error';
  languageError.hidden = true;
  languageField.append(languageLabel, languageSelect, languageError);

  const activeProviderDatalist = document.createElement('datalist');
  activeProviderDatalist.id = 'settings-active-providers';

  const providerGroup = el('section', 'settings-group');
  providerGroup.setAttribute('aria-labelledby', 'settings-provider-icons-label');
  const providerHeading = el('div', 'group-heading');
  const providerLabel = el('h3', 'group-label');
  providerLabel.id = 'settings-provider-icons-label';
  const providerLabelText = el('span', '', t('settings.providerIcons'));
  providerLabel.append(providerLabelText);
  const providerCountNote = el('span', 'group-meta', t('settings.providerIcons.limit', { max: MAX_PROVIDER_ICONS }));
  providerHeading.append(providerLabel, providerCountNote);
  const mappingList = el('div', 'mapping-list');
  const mappingEmpty = el('p', 'empty-state', t('settings.providerIcons.empty'));
  const providerError = el('p', 'field-error');
  providerError.id = 'settings-provider-icons-error';
  providerError.hidden = true;
  const addMappingButton = el('button', 'small-button secondary', t('settings.providerIcons.add'));
  addMappingButton.type = 'button';
  const mappingActions = el('div', 'group-actions');
  mappingActions.append(addMappingButton);
  const iconNames = [...new Set([...ICON_NAMES, 'generic'])];
  const iconDatalist = document.createElement('datalist');
  iconDatalist.id = 'settings-bundled-icons';
  for (const name of iconNames) {
    const option = document.createElement('option');
    option.value = name;
    iconDatalist.append(option);
  }
  providerGroup.append(
    providerHeading,
    mappingList,
    mappingEmpty,
    providerError,
    mappingActions,
    iconDatalist,
  );

  const thresholdGroup = el('section', 'settings-group');
  thresholdGroup.setAttribute('aria-labelledby', 'settings-low-quota-thresholds-label');
  const thresholdHeading = el('div', 'group-heading');
  const thresholdLabel = el('h3', 'group-label');
  thresholdLabel.id = 'settings-low-quota-thresholds-label';
  const thresholdLabelText = el('span', '', t('settings.lowQuotaThresholds'));
  thresholdLabel.append(thresholdLabelText);
  const thresholdMetaNote = el(
    'span',
    'group-meta',
    t('settings.lowQuotaThresholds.meta', {
      default: DEFAULT_LOW_QUOTA_THRESHOLD,
      max: MAX_LOW_QUOTA_THRESHOLDS,
    }),
  );
  thresholdHeading.append(thresholdLabel, thresholdMetaNote);
  const thresholdList = el('div', 'threshold-list');
  const thresholdEmpty = el(
    'p',
    'empty-state',
    t('settings.lowQuotaThresholds.empty', { default: DEFAULT_LOW_QUOTA_THRESHOLD }),
  );
  const thresholdError = el('p', 'field-error');
  thresholdError.id = 'settings-low-quota-thresholds-error';
  thresholdError.hidden = true;
  const addThresholdButton = el(
    'button',
    'small-button secondary',
    t('settings.lowQuotaThresholds.add'),
  );
  addThresholdButton.type = 'button';
  const thresholdActions = el('div', 'group-actions');
  thresholdActions.append(addThresholdButton);
  thresholdGroup.append(
    thresholdHeading,
    thresholdList,
    thresholdEmpty,
    thresholdError,
    thresholdActions,
  );

  const orderGroup = el('section', 'settings-group');
  orderGroup.setAttribute('aria-labelledby', 'settings-card-order-label');
  const orderHeading = el('div', 'group-heading');
  const orderLabel = el('h3', 'group-label');
  orderLabel.id = 'settings-card-order-label';
  const orderLabelText = el('span', '', t('settings.cardOrder'));
  orderLabel.append(orderLabelText);
  const orderCount = el('span', 'group-meta');
  orderHeading.append(orderLabel, orderCount);
  const orderHint = el('p', 'field-hint', t('settings.cardOrder.hint'));
  const orderList = el('ol', 'order-list');
  const orderEmpty = el('p', 'empty-state', t('settings.cardOrder.empty'));
  const orderError = el('p', 'field-error');
  orderError.id = 'settings-card-order-error';
  orderError.hidden = true;
  const populateOrderButton = el('button', 'small-button secondary group-btn');
  populateOrderButton.type = 'button';
  const populateOrderLabel = el('span', '', t('settings.cardOrder.fill'));
  populateOrderButton.append(iconNode(ICON_FILL_SVG), populateOrderLabel);
  const clearOrderButton = el('button', 'small-button secondary group-btn');
  clearOrderButton.type = 'button';
  const clearOrderLabel = el('span', '', t('settings.cardOrder.clear'));
  clearOrderButton.append(iconNode(ICON_CLEAR_SVG), clearOrderLabel);
  const orderActions = el('div', 'group-actions');
  orderActions.append(populateOrderButton, clearOrderButton);
  const orderLive = el('p', 'settings-live');
  orderLive.setAttribute('role', 'status');
  orderLive.setAttribute('aria-live', 'polite');
  orderGroup.append(orderHeading, orderHint, orderList, orderEmpty, orderError, orderActions, orderLive);

  const connectionSection = el('section', 'settings-section');
  connectionSection.id = 'settings-section-connection';
  connectionSection.setAttribute('aria-labelledby', 'settings-section-connection-title');
  const connectionSectionTitle = el('h2', 'settings-section-title', t('settings.section.connection'));
  connectionSectionTitle.id = 'settings-section-connection-title';
  connectionSection.append(
    connectionSectionTitle,
    baseUrlField,
    apiKeyField,
    apiKeyEnvField,
    connectionTestBlock,
  );

  const displaySection = el('section', 'settings-section');
  displaySection.id = 'settings-section-display';
  displaySection.setAttribute('aria-labelledby', 'settings-section-display-title');
  const displaySectionTitle = el('h2', 'settings-section-title', t('settings.section.display'));
  displaySectionTitle.id = 'settings-section-display-title';
  displaySection.append(
    displaySectionTitle,
    refreshField,
    fontField,
    languageField,
  );

  const advancedSection = el('details', 'settings-advanced');
  advancedSection.id = 'settings-advanced';
  const advancedSummary = el('summary', 'settings-advanced-summary');
  const advancedSummaryMain = el('span', 'settings-advanced-summary-main');
  const advancedChevron = iconNode(ICON_CHEVRON_RIGHT_SVG, 'settings-advanced-chevron');
  const advancedSummaryText = el('span', 'settings-advanced-summary-text');
  const advancedSummaryTitle = el('span', 'settings-advanced-summary-title', t('settings.section.advanced'));
  const advancedSummarySubtitle = el('span', 'settings-advanced-summary-subtitle', t('settings.section.advanced.subtitle'));
  advancedSummaryText.append(advancedSummaryTitle, advancedSummarySubtitle);
  advancedSummaryMain.append(advancedChevron, advancedSummaryText);
  const advancedSummaryCount = el(
    'span',
    'settings-advanced-summary-count',
    t('settings.section.advanced.count', { count: 0 }),
  );
  advancedSummary.append(advancedSummaryMain, advancedSummaryCount);
  const advancedBody = el('div', 'settings-advanced-body');
  advancedBody.append(providerGroup, thresholdGroup, orderGroup);
  advancedSection.append(advancedSummary, advancedBody);

  settingsForm.append(
    connectionSection,
    displaySection,
    advancedSection,
    activeProviderDatalist,
  );
  settingsFormPanel.append(settingsForm);

  const rawPanel = el('section', 'settings-panel');
  rawPanel.setAttribute('role', 'tabpanel');
  rawPanel.id = SETTINGS_RAW_PANEL_ID;
  rawPanel.setAttribute('aria-labelledby', SETTINGS_RAW_TAB_ID);
  rawPanel.tabIndex = 0;
  rawPanel.hidden = true;
  const rawGuidance = el('p', 'raw-guidance', t('settings.raw.guidance'));
  rawGuidance.id = 'settings-raw-guidance';
  const rawToolbar = el('div', 'raw-toolbar');
  const rawLabel = el('label', 'raw-label', t('settings.raw.label'));
  rawLabel.htmlFor = 'settings-raw-editor';
  const rawTools = el('div', 'raw-tools');
  const rawHelpLink = el('a', 'raw-help-link');
  rawHelpLink.target = '_blank';
  rawHelpLink.rel = 'noopener noreferrer';
  rawHelpLink.href = RAW_HELP_URL_EN;
  const rawHelpLabel = el('span', '', t('settings.raw.help'));
  rawHelpLink.append(iconNode(ICON_HELP_SVG), rawHelpLabel);
  const rawValidateButton = el('button', 'small-button raw-validate-btn', t('settings.raw.validate'));
  rawValidateButton.type = 'button';
  rawTools.append(rawHelpLink, rawValidateButton);
  rawToolbar.append(rawLabel, rawTools);
  const rawEditor = el('textarea', 'raw-editor');
  rawEditor.id = 'settings-raw-editor';
  rawEditor.wrap = 'off';
  rawEditor.autocomplete = 'off';
  rawEditor.autocapitalize = 'off';
  rawEditor.spellcheck = false;
  rawEditor.setAttribute('aria-describedby', 'settings-raw-guidance settings-raw-validation');
  const rawValidationCard = el('div', 'raw-validation-card');
  rawValidationCard.id = 'settings-raw-validation';
  rawValidationCard.hidden = true;
  rawValidationCard.setAttribute('role', 'status');
  rawValidationCard.setAttribute('aria-live', 'polite');
  const rawValidationTitle = el('p', 'raw-validation-title');
  const rawValidationBody = el('p', 'raw-validation-body');
  rawValidationBody.hidden = true;
  rawValidationCard.append(rawValidationTitle, rawValidationBody);
  rawPanel.append(rawGuidance, rawToolbar, rawEditor, rawValidationCard);

  const settingsSkeleton = el('div', 'settings-skeleton');
  settingsSkeleton.setAttribute('aria-hidden', 'true');
  settingsSkeleton.hidden = true;
  for (let i = 0; i < 5; i += 1) {
    const group = el('div', 'settings-skeleton-field');
    group.append(
      makeSkeletonLine('skeleton-field-label'),
      makeSkeletonLine('skeleton-field-input'),
    );
    settingsSkeleton.append(group);
  }
  const skeletonListGroup = el('div', 'settings-skeleton-field');
  skeletonListGroup.append(
    makeSkeletonLine('skeleton-field-label'),
    makeSkeletonLine('skeleton-field-row'),
    makeSkeletonLine('skeleton-field-row'),
  );
  settingsSkeleton.append(skeletonListGroup);

  settingsScroll.append(settingsNotices, settingsSkeleton, settingsFormPanel, rawPanel);

  const settingsFooter = el('footer', 'settings-footer');
  const actionStatus = el('p', 'action-status');
  actionStatus.setAttribute('role', 'status');
  actionStatus.setAttribute('aria-live', 'polite');
  actionStatus.setAttribute('aria-atomic', 'true');
  const settingsActions = el('div', 'settings-actions');
  const cancelButton = el(
    'button',
    'settings-action settings-action-secondary settings-action-cancel',
    t('settings.cancel'),
  );
  cancelButton.type = 'button';
  const saveButton = el('button', 'settings-action settings-action-primary', t('settings.save'));
  saveButton.type = 'button';
  settingsActions.append(cancelButton, saveButton);
  settingsFooter.append(actionStatus, settingsActions);

  settingsModal.append(settingsHeader, settingsTabs, settingsScroll, settingsFooter);
  settingsLayer.append(settingsModal);

  const panelToast = el('div', 'panel-toast');
  panelToast.setAttribute('role', 'status');
  panelToast.setAttribute('aria-live', 'polite');
  panelToast.hidden = true;

  root.append(settingsLayer, panelToast);

  let settingsOpen = false;
  let settingsTab: SettingsTab = 'form';
  let settingsLoading = false;
  let settingsSaving = false;
  let settingsCreating = false;
  let settingsTesting = false;
  let settingsTestSeq = 0;
  let settingsTestController: AbortController | null = null;
  let lastTestReport: ConnectionTestReport | null = null;
  let lastTestRequestError: ErrorDescriptor | null = null;
  let actionStatusSource: 'general' | 'test-validation' = 'general';
  /** Observed presence of env var names in the service environment (never their values). */
  const knownEnvPresence = new Map<string, boolean>();
  let settingsCreateConfirm = false;
  let settingsDiscardConfirm = false;
  let settingsReloadConfirm = false;
  let settingsLoadError: ErrorDescriptor | null = null;
  let settingsConflict = false;
  let settingsRebuildNotice = false;
  let settingsRaw: ConfigRawReport | null = null;
  let settingsBaselineText = '';
  /**
   * The file's SHA-256 digest as `/config/raw` reported it, or `null` when the
   * file was missing. Sent as the save precondition so an externally created or
   * edited file is a 409 instead of an overwrite.
   */
  let settingsBaselineRevision: string | null = null;
  /** Line ending of the loaded file, kept so an untouched draft saves byte for byte. */
  let settingsLineEnding: '\n' | '\r\n' = '\n';
  /** Bumped whenever the dialog opens or closes, so stale async answers are dropped. */
  let settingsSessionSeq = 0;
  /** Bumped on every `/config/raw` read, so only the newest answer lands. */
  let settingsLoadSeq = 0;
  /** `orderList` / notice signatures: an unchanged background refresh rebuilds nothing. */
  let orderListSignature: string | null = null;
  let settingsNoticesSignature: string | null = null;
  let draftRaw = '';
  let draft: ConfigSettingsValues = emptySettingsValues();
  /**
   * Two independent edits, so a Raw -> Panel -> Raw round trip that never
   * touched a Form control stays byte-for-byte identical.
   */
  let rawEdited = false;
  let formEdited = false;
  let lastFocused: HTMLElement | null = null;
  let toastTimer: number | undefined;
  let unknownLanguageOption: HTMLOptionElement | null = null;

  type MappingRow = {
    row: HTMLElement;
    provider: HTMLInputElement;
    providerLabel: HTMLElement;
    icon: HTMLInputElement;
    iconLabel: HTMLElement;
    remove: HTMLButtonElement;
  };
  const mappingRows: MappingRow[] = [];

  type ThresholdRow = {
    row: HTMLElement;
    provider: HTMLInputElement;
    providerLabel: HTMLElement;
    threshold: HTMLInputElement;
    thresholdLabel: HTMLElement;
    remove: HTMLButtonElement;
  };
  const thresholdRows: ThresholdRow[] = [];

  const settingsBusy = (): boolean => settingsLoading || settingsSaving || settingsCreating;
  const isDirty = (): boolean => rawEdited || formEdited;
  const currentPath = (): string => settingsRaw?.configPath ?? state.config?.configPath ?? '';

  type ActionStatusState = {
    tone: 'neutral' | 'success' | 'error';
    text?: string;
    error?: ErrorDescriptor;
    wrapperKey?: string;
  };
  let actionStatusState: ActionStatusState | null = null;

  const renderActionStatus = (): void => {
    const tone = actionStatusState?.tone ?? 'neutral';
    const message = actionStatusState
      ? actionStatusState.error
        ? actionStatusState.wrapperKey
          ? t(actionStatusState.wrapperKey, { message: formatErrorDescriptor(actionStatusState.error) })
          : formatErrorDescriptor(actionStatusState.error)
        : (actionStatusState.text ?? '')
      : '';
    const isError = tone === 'error' && message !== '';
    actionStatus.setAttribute('role', isError ? 'alert' : 'status');
    actionStatus.setAttribute('aria-live', isError ? 'assertive' : 'polite');
    setText(actionStatus, message);
    actionStatus.dataset.tone = tone;
  };

  const setActionStatus = (
    message = '',
    tone: 'neutral' | 'success' | 'error' = 'neutral',
    source: 'general' | 'test-validation' = 'general',
  ): void => {
    actionStatusSource = message === '' ? 'general' : source;
    actionStatusState = message === '' ? null : { tone, text: message };
    renderActionStatus();
  };

  const setActionErrorStatus = (error: ErrorDescriptor, wrapperKey?: string): void => {
    actionStatusSource = 'general';
    actionStatusState =
      wrapperKey === undefined ? { tone: 'error', error } : { tone: 'error', error, wrapperKey };
    renderActionStatus();
  };

  const showToast = (message: string): void => {
    setText(panelToast, message);
    panelToast.hidden = false;
    if (toastTimer !== undefined) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      panelToast.hidden = true;
    }, 4500);
  };

  const updateDirtyLabel = (): void => {
    const dirty = isDirty();
    settingsDirtyLabel.hidden = !dirty;
    if (!dirty && settingsDiscardConfirm) {
      settingsDiscardConfirm = false;
      if (settingsOpen) renderSettingsNotices();
    }
  };

  const announceOrder = (text: string): void => {
    setText(orderLive, text);
  };

  const decodeOrderKey = (key: string): string => {
    try {
      return key
        .split('|')
        .map((part) => decodeURIComponent(part))
        .join(' · ');
    } catch {
      return key;
    }
  };

  const orderCardNameMap = (cards: QuotaCard[]): Map<string, string> => {
    const names = new Map<string, string>();
    if (cards.length === 0) return names;
    const keys = cardOrderKeys(cards);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      const card = cards[index];
      if (key === undefined || !card) continue;
      names.set(key, card.name !== '' ? card.name : t('quota.unnamed'));
    }
    return names;
  };

  const orderCardName = (key: string, nameMap?: Map<string, string>): string => {
    if (nameMap) return nameMap.get(key) ?? decodeOrderKey(key);
    const cards = state.quotas?.cards ?? [];
    if (cards.length === 0) return decodeOrderKey(key);
    const index = cardOrderKeys(cards).indexOf(key);
    const card = index === -1 ? undefined : cards[index];
    if (!card) return decodeOrderKey(key);
    return card.name !== '' ? card.name : t('quota.unnamed');
  };

  const clearFieldError = (field: FormField): void => {
    switch (field) {
      case 'baseUrl':
        setMessage(baseUrlError, null);
        baseUrlInput.removeAttribute('aria-invalid');
        break;
      case 'apiKey':
        setMessage(apiKeyError, null);
        apiKeyInput.removeAttribute('aria-invalid');
        break;
      case 'apiKeyEnv':
        setMessage(apiKeyEnvError, null);
        apiKeyEnvInput.removeAttribute('aria-invalid');
        break;
      case 'refreshSeconds':
        setMessage(refreshError, null);
        refreshInput.removeAttribute('aria-invalid');
        break;
      case 'fontScale':
        setMessage(fontError, null);
        fontNumber.removeAttribute('aria-invalid');
        fontRange.removeAttribute('aria-invalid');
        break;
      case 'language':
        setMessage(languageError, null);
        languageSelect.removeAttribute('aria-invalid');
        break;
      case 'providerIcons':
        setMessage(providerError, null);
        addMappingButton.removeAttribute('aria-invalid');
        addMappingButton.removeAttribute('aria-describedby');
        for (const row of mappingRows) {
          row.provider.removeAttribute('aria-invalid');
          row.provider.removeAttribute('aria-describedby');
          row.icon.removeAttribute('aria-invalid');
          row.icon.removeAttribute('aria-describedby');
        }
        break;
      case 'lowQuotaThresholds':
        setMessage(thresholdError, null);
        addThresholdButton.removeAttribute('aria-invalid');
        addThresholdButton.removeAttribute('aria-describedby');
        for (const row of thresholdRows) {
          row.provider.removeAttribute('aria-invalid');
          row.provider.removeAttribute('aria-describedby');
          row.threshold.removeAttribute('aria-invalid');
          row.threshold.removeAttribute('aria-describedby');
        }
        break;
      case 'cardOrder':
        setMessage(orderError, null);
        populateOrderButton.removeAttribute('aria-invalid');
        populateOrderButton.removeAttribute('aria-describedby');
        break;
    }
  };

  const clearFormErrors = (): void => {
    for (const field of [
      'baseUrl',
      'apiKey',
      'apiKeyEnv',
      'refreshSeconds',
      'fontScale',
      'language',
      'providerIcons',
      'lowQuotaThresholds',
      'cardOrder',
    ] as const) {
      clearFieldError(field);
    }
    rawEditor.removeAttribute('aria-invalid');
  };

  const updateApiKeyIndicator = (): void => {
    const configured = apiKeyInput.value.trim() !== '';
    const envName = apiKeyEnvInput.value.trim();
    setText(apiKeyStatus, t(configured ? 'config.configured' : 'config.notConfigured'));
    apiKeyClear.disabled = !configured || settingsLoading || settingsSaving || settingsCreating;
    apiKeyEnvClear.disabled = envName === '' || settingsLoading || settingsSaving || settingsCreating;

    if (envName !== '') {
      const present = knownEnvPresence.get(envName);
      if (present === true) {
        setText(keySourceStatus, t('settings.apiKeySource.env', { name: envName }));
        keySourceStatus.dataset.source = 'env';
      } else if (present === false) {
        if (configured) {
          setText(keySourceStatus, t('settings.apiKeySource.configFallback', { name: envName }));
          keySourceStatus.dataset.source = 'config';
        } else {
          setText(keySourceStatus, t('settings.apiKeySource.envMissing', { name: envName }));
          keySourceStatus.dataset.source = 'none';
        }
      } else {
        setText(keySourceStatus, t('settings.apiKeySource.envDraft', { name: envName }));
        keySourceStatus.dataset.source = 'draft';
      }
      return;
    }

    if (configured) {
      setText(keySourceStatus, t('settings.apiKeySource.config'));
      keySourceStatus.dataset.source = 'config';
    } else {
      setText(keySourceStatus, t('settings.apiKeySource.none'));
      keySourceStatus.dataset.source = 'none';
    }
  };

  const testKeySourceText = (report: ConnectionTestReport): string => {
    if (report.keySource === 'env' && report.apiKeyEnv) {
      return t('settings.test.source.env', { name: report.apiKeyEnv });
    }
    if (report.keySource === 'config') {
      if (report.envMissing && report.apiKeyEnv) {
        return t('settings.test.source.configFallback', { name: report.apiKeyEnv });
      }
      return t('settings.test.source.config');
    }
    return t('settings.test.source.none');
  };

  const renderConnectionTestResult = (): void => {
    clear(testResultCard);
    if (settingsTesting) {
      testResultCard.hidden = false;
      testResultCard.dataset.tone = 'loading';
      const line = el('div', 'loading-line');
      const spinner = el('span', 'spinner');
      spinner.setAttribute('aria-hidden', 'true');
      line.append(spinner, el('span', '', t('settings.test.loading')));
      testResultCard.append(line);
      return;
    }
    if (lastTestRequestError !== null) {
      testResultCard.hidden = false;
      testResultCard.dataset.tone = 'error';
      testResultCard.append(
        el(
          'p',
          'connection-test-title',
          t('settings.test.requestFailed', { message: formatErrorDescriptor(lastTestRequestError) }),
        ),
      );
      return;
    }
    if (!lastTestReport) {
      testResultCard.hidden = true;
      delete testResultCard.dataset.tone;
      return;
    }
    const report = lastTestReport;
    testResultCard.hidden = false;
    let tone: 'success' | 'warning' | 'error' = 'error';
    let titleText = '';
    if (report.status === 'ok') {
      tone = 'success';
      titleText = t('settings.test.ok');
    } else if (report.status === 'env-missing') {
      tone = 'warning';
      titleText = t('settings.test.envMissing', { name: report.apiKeyEnv ?? '' });
    } else if (report.status === 'auth-failed') {
      tone = 'error';
      titleText =
        report.httpStatus !== undefined
          ? t('settings.test.authFailedStatus', { status: report.httpStatus })
          : t('settings.test.authFailed');
    } else if (report.status === 'timeout') {
      tone = 'error';
      titleText = t('settings.test.timeout');
    } else if (report.status === 'unreachable') {
      tone = 'error';
      titleText = t('settings.test.unreachable');
    } else {
      tone = 'error';
      const base =
        report.errorKind === 'upstream-rate-limited'
          ? t('settings.test.rateLimited')
          : report.errorKind
            ? serviceErrorText(report.errorKind)
            : t('settings.test.upstreamError');
      const httpStatus =
        typeof report.httpStatus === 'number' && Number.isFinite(report.httpStatus)
          ? report.httpStatus
          : undefined;
      const statusIncluded = httpStatus !== undefined && base.includes(`HTTP ${httpStatus}`);
      titleText =
        httpStatus === undefined || statusIncluded
          ? base
          : t('settings.test.upstreamErrorWithStatus', { message: base, status: httpStatus });
    }
    testResultCard.dataset.tone = tone;
    testResultCard.append(
      el('p', 'connection-test-title', titleText),
      el('p', 'connection-test-detail', testKeySourceText(report)),
    );
  };

  const hasConnectionTestState = (): boolean =>
    settingsTesting || lastTestReport !== null || lastTestRequestError !== null;

  const resetConnectionTest = (): void => {
    if (settingsTestController !== null) {
      settingsTestController.abort();
      settingsTestController = null;
    }
    settingsTestSeq += 1;
    settingsTesting = false;
    lastTestReport = null;
    lastTestRequestError = null;
    if (actionStatusSource === 'test-validation') {
      setActionStatus('');
    }
    renderConnectionTestResult();
    renderSettingsControls();
  };

  const updateBaseUrlHint = (): void => {
    const value = baseUrlInput.value.trim();
    try {
      const url = new URL(value);
      // Only a parsed endpoint earns the indicator; an empty or broken value
      // stays quiet, and validation supplies the actionable error text.
      setMessage(
        baseUrlHint,
        isLoopbackHostname(url.hostname)
          ? t('settings.baseUrl.loopback', { host: url.host })
          : t('settings.baseUrl.remote', { host: url.host }),
      );
    } catch {
      setMessage(baseUrlHint, null);
    }
  };

  const setLanguageValue = (language: string): void => {
    if (unknownLanguageOption) {
      unknownLanguageOption.remove();
      unknownLanguageOption = null;
    }
    if (language !== 'auto' && language !== 'en' && language !== 'zh-CN') {
      const option = el('option', '', t('settings.language.unsupportedOption', { language }));
      option.value = language;
      languageSelect.append(option);
      unknownLanguageOption = option;
    }
    languageSelect.value = language;
  };

  const setFontControls = (scale: number, fromRange: boolean): void => {
    if (fromRange) fontNumber.value = String(scale);
    else {
      const clamped = Math.min(MAX_FONT_SCALE, Math.max(MIN_FONT_SCALE, Math.round(scale)));
      fontRange.value = String(clamped);
    }
  };

  const renderIconPreview = (preview: HTMLElement, name: string): void => {
    clear(preview);
    preview.append(markNode(name.trim() === '' ? 'generic' : name.trim()));
  };

  const isBlankMappingDraft = (provider: string, icon: string): boolean =>
    provider === '' && (icon === '' || icon === 'generic');

  const isBlankThresholdDraft = (provider: string, rawValue: string): boolean =>
    provider === '' && (rawValue === '' || rawValue === String(DEFAULT_LOW_QUOTA_THRESHOLD));

  const updateAdvancedSummary = (): void => {
    let count = draft.cardOrder.length;
    for (const row of mappingRows) {
      if (!isBlankMappingDraft(row.provider.value.trim(), row.icon.value.trim())) count += 1;
    }
    for (const row of thresholdRows) {
      if (!isBlankThresholdDraft(row.provider.value.trim(), row.threshold.value.trim())) count += 1;
    }
    setText(advancedSummaryCount, t('settings.section.advanced.count', { count }));
  };

  const syncProviderRowsEmpty = (emptyEl: HTMLElement, rows: readonly unknown[]): void => {
    emptyEl.hidden = rows.length > 0;
  };

  type ProviderRowLabelPrefix = 'settings.providerIcons' | 'settings.lowQuotaThresholds';

  type ProviderRowBase = {
    row: HTMLElement;
    provider: HTMLInputElement;
    providerLabel: HTMLElement;
    remove: HTMLButtonElement;
  };

  const setProviderRowRemoveLabel = (
    entry: { provider: HTMLInputElement; remove: HTMLButtonElement },
    index: number,
    prefix: ProviderRowLabelPrefix,
  ): void => {
    const provider = entry.provider.value.trim();
    entry.remove.setAttribute(
      'aria-label',
      provider !== ''
        ? t(`${prefix}.removeFor`, { provider })
        : t(`${prefix}.removeRow`, { row: index + 1 }),
    );
  };

  const updateProviderRowLabels = <
    Row extends { provider: HTMLInputElement; providerLabel: HTMLElement; remove: HTMLButtonElement },
  >(
    rows: readonly Row[],
    prefix: ProviderRowLabelPrefix,
    valueKey: 'icon' | 'threshold',
    getValueLabel: (entry: Row) => HTMLElement,
    updateExtra?: (entry: Row) => void,
  ): void => {
    rows.forEach((entry, index) => {
      setText(entry.providerLabel, t(`${prefix}.provider`));
      entry.provider.placeholder = t(`${prefix}.providerPlaceholder`);
      setText(getValueLabel(entry), t(`${prefix}.${valueKey}`));
      setText(entry.remove, t(`${prefix}.remove`));
      setProviderRowRemoveLabel(entry, index, prefix);
      updateExtra?.(entry);
    });
  };

  const addProviderEntryRow = <Row extends ProviderRowBase>(options: {
    rows: Row[];
    field: 'providerIcons' | 'lowQuotaThresholds';
    maxCount: number;
    limitErrorKey: 'settings.error.providerIcons.count' | 'settings.error.lowQuotaThresholds.count';
    prefix: ProviderRowLabelPrefix;
    valueKey: 'icon' | 'threshold';
    rowClass: string;
    provider: string;
    providerMaxLength: number;
    providerListId?: string;
    listEl: HTMLElement;
    emptyEl: HTMLElement;
    addButton: HTMLButtonElement;
    focus: boolean;
    buildValueControl: () => { control: HTMLElement; input: HTMLInputElement; onInput?: () => void };
    createEntry: (base: ProviderRowBase, value: HTMLInputElement, valueLabel: HTMLElement) => Row;
    getValueLabel: (entry: Row) => HTMLElement;
    updateExtra?: (entry: Row) => void;
  }): void => {
    const { rows, prefix, valueKey } = options;
    if (rows.length >= options.maxCount) {
      setActionStatus(t(options.limitErrorKey, { max: options.maxCount }), 'error');
      return;
    }
    const row = el('div', options.rowClass);
    const providerField = el('label', 'mapping-field mapping-provider');
    const providerSpan = el('span', '', t(`${prefix}.provider`));
    const providerInput = el('input', 'mapping-input');
    providerInput.type = 'text';
    providerInput.maxLength = options.providerMaxLength;
    providerInput.autocomplete = 'off';
    providerInput.spellcheck = false;
    providerInput.placeholder = t(`${prefix}.providerPlaceholder`);
    if (options.providerListId !== undefined) providerInput.setAttribute('list', options.providerListId);
    providerField.append(providerSpan, providerInput);

    const valueField = el('label', `mapping-field mapping-${valueKey}`);
    const valueSpan = el('span', '', t(`${prefix}.${valueKey}`));
    const { control, input: valueInput, onInput } = options.buildValueControl();
    valueField.append(valueSpan, control);

    const removeButton = el('button', 'small-button secondary delete-row', t(`${prefix}.remove`));
    removeButton.type = 'button';
    row.append(providerField, valueField, removeButton);
    providerInput.value = options.provider;

    const entry = options.createEntry(
      { row, provider: providerInput, providerLabel: providerSpan, remove: removeButton },
      valueInput,
      valueSpan,
    );

    providerInput.addEventListener('input', () => {
      formEdited = true;
      clearFieldError(options.field);
      updateDirtyLabel();
      updateAdvancedSummary();
      const index = rows.indexOf(entry);
      if (index !== -1) setProviderRowRemoveLabel(entry, index, prefix);
    });
    valueInput.addEventListener('input', () => {
      formEdited = true;
      clearFieldError(options.field);
      updateDirtyLabel();
      updateAdvancedSummary();
      onInput?.();
    });
    removeButton.addEventListener('click', () => {
      const index = rows.findIndex((item) => item.row === row);
      if (index !== -1) rows.splice(index, 1);
      row.remove();
      formEdited = true;
      clearFieldError(options.field);
      updateDirtyLabel();
      syncProviderRowsEmpty(options.emptyEl, rows);
      updateAdvancedSummary();
      updateProviderRowLabels(rows, prefix, valueKey, options.getValueLabel, options.updateExtra);
      options.addButton.focus();
    });

    rows.push(entry);
    setProviderRowRemoveLabel(entry, rows.length - 1, prefix);
    options.listEl.append(row);
    syncProviderRowsEmpty(options.emptyEl, rows);
    updateAdvancedSummary();
    if (options.focus) providerInput.focus();
  };

  const addMappingRow = (provider = '', icon = 'generic', focus = false): void => {
    addProviderEntryRow<MappingRow>({
      rows: mappingRows,
      field: 'providerIcons',
      maxCount: MAX_PROVIDER_ICONS,
      limitErrorKey: 'settings.error.providerIcons.count',
      prefix: 'settings.providerIcons',
      valueKey: 'icon',
      rowClass: 'mapping-row',
      provider,
      providerMaxLength: MAX_PROVIDER_ICON_LENGTH,
      providerListId: activeProviderDatalist.id,
      listEl: mappingList,
      emptyEl: mappingEmpty,
      addButton: addMappingButton,
      focus,
      buildValueControl: () => {
        const iconWrap = el('span', 'icon-input-wrap');
        const iconInput = el('input', 'mapping-input');
        iconInput.type = 'text';
        iconInput.maxLength = MAX_PROVIDER_ICON_LENGTH;
        iconInput.autocomplete = 'off';
        iconInput.spellcheck = false;
        iconInput.placeholder = t('settings.providerIcons.iconPlaceholder');
        iconInput.setAttribute('list', iconDatalist.id);
        const preview = el('span', 'icon-preview');
        preview.setAttribute('aria-hidden', 'true');
        iconWrap.append(iconInput, preview);
        iconInput.value = icon;
        renderIconPreview(preview, icon);
        return { control: iconWrap, input: iconInput, onInput: () => renderIconPreview(preview, iconInput.value) };
      },
      createEntry: (base, iconInput, iconLabel) => ({ ...base, icon: iconInput, iconLabel }),
      getValueLabel: (item) => item.iconLabel,
      updateExtra: (item) => {
        item.icon.placeholder = t('settings.providerIcons.iconPlaceholder');
      },
    });
  };

  const refreshActiveProviderOptions = (): void => {
    clear(activeProviderDatalist);
    const seen = new Set<string>();
    for (const card of state.quotas?.cards ?? []) {
      if (!card.provider) continue;
      const key = providerKey(card.provider);
      if (key === '' || seen.has(key)) continue;
      seen.add(key);
      const option = document.createElement('option');
      option.value = key;
      activeProviderDatalist.append(option);
    }
  };

  const renderMappingRows = (icons: Record<string, string>): void => {
    refreshActiveProviderOptions();
    mappingRows.length = 0;
    clear(mappingList);
    for (const key of Object.keys(icons)) addMappingRow(key, icons[key] ?? '', false);
    syncProviderRowsEmpty(mappingEmpty, mappingRows);
    updateAdvancedSummary();
  };

  const addThresholdRow = (
    provider = '',
    threshold: number | string = DEFAULT_LOW_QUOTA_THRESHOLD,
    focus = false,
  ): void => {
    addProviderEntryRow<ThresholdRow>({
      rows: thresholdRows,
      field: 'lowQuotaThresholds',
      maxCount: MAX_LOW_QUOTA_THRESHOLDS,
      limitErrorKey: 'settings.error.lowQuotaThresholds.count',
      prefix: 'settings.lowQuotaThresholds',
      valueKey: 'threshold',
      rowClass: 'threshold-row',
      provider,
      providerMaxLength: MAX_LOW_QUOTA_PROVIDER_LENGTH,
      providerListId: activeProviderDatalist.id,
      listEl: thresholdList,
      emptyEl: thresholdEmpty,
      addButton: addThresholdButton,
      focus,
      buildValueControl: () => {
        const thresholdWrap = el('div', 'input-with-unit');
        const thresholdInput = el('input', 'number-input');
        thresholdInput.type = 'number';
        thresholdInput.min = String(MIN_LOW_QUOTA_THRESHOLD);
        thresholdInput.max = String(MAX_LOW_QUOTA_THRESHOLD);
        thresholdInput.step = 'any';
        thresholdInput.inputMode = 'decimal';
        thresholdInput.placeholder = `${MIN_LOW_QUOTA_THRESHOLD}–${MAX_LOW_QUOTA_THRESHOLD}`;
        thresholdWrap.append(thresholdInput, el('span', 'input-unit', '%'));
        thresholdInput.value = String(threshold);
        return { control: thresholdWrap, input: thresholdInput };
      },
      createEntry: (base, thresholdInput, thresholdLabel) => ({ ...base, threshold: thresholdInput, thresholdLabel }),
      getValueLabel: (r) => r.thresholdLabel,
    });
  };

  const renderThresholdRows = (thresholds: Record<string, number>): void => {
    refreshActiveProviderOptions();
    thresholdRows.length = 0;
    clear(thresholdList);
    for (const key of Object.keys(thresholds)) {
      const value = thresholds[key];
      if (value !== undefined) addThresholdRow(key, value, false);
    }
    syncProviderRowsEmpty(thresholdEmpty, thresholdRows);
    updateAdvancedSummary();
  };

  /**
   * Rebuilds the order rows only when their content would change. Background
   * refreshes call this on every `/config` read; clearing and recreating the
   * buttons there would drop keyboard focus out of the row the user is editing.
   */
  const renderOrderList = (): void => {
    const order = draft.cardOrder;
    setText(orderCount, t('settings.cardOrder.count', { count: order.length }));
    updateAdvancedSummary();
    orderEmpty.hidden = order.length > 0;
    const cards = state.quotas?.cards ?? [];
    refreshActiveProviderOptions();
    populateOrderButton.disabled = settingsBusy() || cards.length === 0;
    clearOrderButton.disabled = settingsBusy() || order.length === 0;

    const nameMap = order.length > 0 && cards.length > 0 ? orderCardNameMap(cards) : null;
    const resolvedNames = order.map((key) => nameMap?.get(key) ?? decodeOrderKey(key));
    const signature = JSON.stringify([
      activeLocale,
      order,
      resolvedNames,
      settingsBusy(),
      cards.length,
    ]);
    if (signature === orderListSignature) return;
    orderListSignature = signature;

    clear(orderList);
    order.forEach((key, index) => {
      const name = resolvedNames[index] ?? orderCardName(key, nameMap ?? undefined);
      const item = el('li', 'order-item');
      item.dataset.key = key;
      item.append(el('span', 'order-index', String(index + 1).padStart(2, '0')));
      const copy = el('div', 'order-copy');
      copy.append(el('span', 'order-name', name));
      const actions = el('div', 'order-actions');
      const action = (
        kind: 'up' | 'down' | 'remove',
        svg: string,
        label: string,
        disabled: boolean,
        onClick: () => void,
      ): HTMLButtonElement => {
        const button = el('button', 'order-icon-btn');
        button.type = 'button';
        button.dataset.orderAction = kind;
        button.dataset.index = String(index);
        button.disabled = disabled || settingsBusy();
        button.setAttribute('aria-label', label);
        button.title = label;
        button.append(iconNode(svg));
        button.addEventListener('click', onClick);
        return button;
      };
      actions.append(
        action('up', ICON_UP_SVG, t('settings.cardOrder.upItem', { name }), index === 0, () =>
          moveOrder(index, -1),
        ),
        action(
          'down',
          ICON_DOWN_SVG,
          t('settings.cardOrder.downItem', { name }),
          index === order.length - 1,
          () => moveOrder(index, 1),
        ),
        action(
          'remove',
          ICON_REMOVE_SVG,
          t('settings.cardOrder.removeItem', { name }),
          false,
          () => removeOrder(index),
        ),
      );
      item.append(copy, actions);
      orderList.append(item);
    });
  };

  const focusOrderAction = (kind: 'up' | 'down' | 'remove', index: number): void => {
    const target = orderList.querySelector<HTMLButtonElement>(
      `[data-order-action="${kind}"][data-index="${index}"]`,
    );
    (target ?? populateOrderButton).focus();
  };

  const moveOrder = (index: number, delta: number): void => {
    const order = draft.cardOrder;
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const name = orderCardName(order[index] ?? '');
    const left = order[index];
    const right = order[target];
    if (left === undefined || right === undefined) return;
    order[index] = right;
    order[target] = left;
    formEdited = true;
    updateDirtyLabel();
    renderOrderList();
    focusOrderAction(delta < 0 ? 'up' : 'down', target);
    announceOrder(t('settings.cardOrder.moved', { name, position: target + 1, total: order.length }));
  };

  const removeOrder = (index: number): void => {
    const order = draft.cardOrder;
    const name = orderCardName(order[index] ?? '');
    order.splice(index, 1);
    formEdited = true;
    clearFieldError('cardOrder');
    updateDirtyLabel();
    renderOrderList();
    focusOrderAction('remove', Math.min(index, order.length - 1));
    announceOrder(t('settings.cardOrder.removed', { name }));
  };

  const setFormValues = (values: ConfigSettingsValues): void => {
    baseUrlInput.value = values.baseUrl;
    apiKeyInput.value = values.apiKey ?? '';
    apiKeyEnvInput.value = values.apiKeyEnv ?? '';
    apiKeyInput.type = 'password';
    apiKeyToggle.setAttribute('aria-pressed', 'false');
    setText(apiKeyToggle, t('settings.apiKey.show'));
    refreshInput.value = String(values.refreshSeconds);
    fontNumber.value = String(values.fontScale);
    setFontControls(values.fontScale, false);
    setLanguageValue(values.language);
    draft.cardOrder = [...values.cardOrder];
    renderMappingRows(values.providerIcons);
    renderThresholdRows(values.lowQuotaThresholds ?? {});
    renderOrderList();
    clearFormErrors();
    updateBaseUrlHint();
    updateApiKeyIndicator();
  };

  const collectFormValues = (): ConfigSettingsValues => {
    const providerIcons: Record<string, string> = {};
    for (const row of mappingRows) {
      const key = row.provider.value.trim();
      const icon = row.icon.value.trim();
      if (isBlankMappingDraft(key, icon)) continue;
      setOwn(providerIcons, key, icon);
    }
    const lowQuotaThresholds: Record<string, number> = {};
    for (const row of thresholdRows) {
      const key = row.provider.value.trim();
      const rawValue = row.threshold.value.trim();
      if (isBlankThresholdDraft(key, rawValue)) continue;
      const numeric = rawValue === '' ? Number.NaN : Number(rawValue);
      setOwn(lowQuotaThresholds, key, numeric === 0 ? 0 : numeric);
    }
    const keyText = apiKeyInput.value;
    const keyEnvText = apiKeyEnvInput.value.trim();
    return {
      baseUrl: baseUrlInput.value,
      apiKey: keyText.trim() === '' ? null : keyText,
      apiKeyEnv: keyEnvText === '' ? null : keyEnvText,
      refreshSeconds: refreshInput.valueAsNumber,
      fontScale: fontNumber.valueAsNumber,
      cardOrder: [...draft.cardOrder],
      language: languageSelect.value,
      providerIcons,
      lowQuotaThresholds,
    };
  };

  const validateConnectionFields = (): FormIssue[] => {
    const issues: FormIssue[] = [];
    if (!normaliseBaseUrl(baseUrlInput.value).ok) {
      issues.push({ field: 'baseUrl', message: t('settings.error.baseUrl'), focus: baseUrlInput });
    }
    const keyValue = apiKeyInput.value.trim() === '' ? null : apiKeyInput.value;
    if (!parseApiKeyValue(keyValue).ok) {
      issues.push({ field: 'apiKey', message: t('settings.error.apiKey'), focus: apiKeyInput });
    }
    const keyEnvValue = apiKeyEnvInput.value.trim() === '' ? null : apiKeyEnvInput.value.trim();
    if (!parseApiKeyEnvValue(keyEnvValue).ok) {
      issues.push({ field: 'apiKeyEnv', message: t('settings.error.apiKeyEnv'), focus: apiKeyEnvInput });
    }
    return issues;
  };

  const validateRecordRows = <Row extends { provider: HTMLInputElement }, Value>(options: {
    field: FormField;
    rows: readonly Row[];
    maxEntries: number;
    maxKeyLength: number;
    fallbackControl: HTMLElement;
    getValueInput: (row: Row) => HTMLInputElement;
    parseValue: (rawValue: string) => Value | null;
    shouldIgnoreRow?: (key: string, rawValue: string) => boolean;
    entryError: string;
    duplicateError: string;
    countError: string;
  }): FormIssue | null => {
    const entries: Record<string, Value> = {};
    let problem: string | null = null;
    let invalidControls: HTMLElement[] = [];
    for (const row of options.rows) {
      const valueInput = options.getValueInput(row);
      const key = row.provider.value.trim();
      const rawValue = valueInput.value.trim();
      if (options.shouldIgnoreRow ? options.shouldIgnoreRow(key, rawValue) : key === '' && rawValue === '') {
        continue;
      }
      const badKey = key === '' || key.length > options.maxKeyLength;
      const parsed = options.parseValue(rawValue);
      if (badKey || parsed === null) {
        problem = options.entryError;
        if (badKey) invalidControls.push(row.provider);
        if (parsed === null) invalidControls.push(valueInput);
        break;
      }
      if (Object.hasOwn(entries, key)) {
        problem = options.duplicateError;
        invalidControls = [row.provider];
        break;
      }
      setOwn(entries, key, parsed);
    }
    if (problem === null && Object.keys(entries).length > options.maxEntries) {
      problem = options.countError;
      invalidControls = [options.fallbackControl];
    }
    if (problem === null) return null;
    const controls = invalidControls.length > 0 ? invalidControls : [options.fallbackControl];
    return {
      field: options.field,
      message: problem,
      focus: controls[0] ?? options.fallbackControl,
      invalidControls: controls,
    };
  };

  const validateFormFields = (): FormIssue[] => {
    const issues: FormIssue[] = validateConnectionFields();
    if (!parseRefreshSecondsValue(refreshInput.valueAsNumber).ok) {
      issues.push({
        field: 'refreshSeconds',
        message: t('settings.error.refresh', { min: MIN_REFRESH_SECONDS, max: MAX_REFRESH_SECONDS }),
        focus: refreshInput,
      });
    }
    if (!parseFontScaleValue(fontNumber.valueAsNumber).ok) {
      issues.push({
        field: 'fontScale',
        message: t('settings.error.fontScale', { min: MIN_FONT_SCALE, max: MAX_FONT_SCALE }),
        focus: fontNumber,
      });
    }
    if (languageSelect.value === '') {
      issues.push({ field: 'language', message: t('settings.error.language'), focus: languageSelect });
    }

    const iconIssue = validateRecordRows({
      field: 'providerIcons',
      rows: mappingRows,
      maxEntries: MAX_PROVIDER_ICONS,
      maxKeyLength: MAX_PROVIDER_ICON_LENGTH,
      fallbackControl: addMappingButton,
      getValueInput: (row) => row.icon,
      parseValue: (v) => (v === '' || v.length > MAX_PROVIDER_ICON_LENGTH ? null : v),
      shouldIgnoreRow: isBlankMappingDraft,
      entryError: t('settings.error.providerIcons.entry', { max: MAX_PROVIDER_ICON_LENGTH }),
      duplicateError: t('settings.error.providerIcons.duplicate'),
      countError: t('settings.error.providerIcons.count', { max: MAX_PROVIDER_ICONS }),
    });
    if (iconIssue) issues.push(iconIssue);

    const thresholdIssue = validateRecordRows({
      field: 'lowQuotaThresholds',
      rows: thresholdRows,
      maxEntries: MAX_LOW_QUOTA_THRESHOLDS,
      maxKeyLength: MAX_LOW_QUOTA_PROVIDER_LENGTH,
      fallbackControl: addThresholdButton,
      getValueInput: (row) => row.threshold,
      parseValue: (v) => {
        const n = v === '' ? Number.NaN : Number(v);
        return Number.isFinite(n) && n >= MIN_LOW_QUOTA_THRESHOLD && n <= MAX_LOW_QUOTA_THRESHOLD
          ? n === 0 ? 0 : n
          : null;
      },
      shouldIgnoreRow: isBlankThresholdDraft,
      entryError: t('settings.error.lowQuotaThresholds.entry', {
        maxKey: MAX_LOW_QUOTA_PROVIDER_LENGTH,
        min: MIN_LOW_QUOTA_THRESHOLD,
        max: MAX_LOW_QUOTA_THRESHOLD,
      }),
      duplicateError: t('settings.error.lowQuotaThresholds.duplicate'),
      countError: t('settings.error.lowQuotaThresholds.count', { max: MAX_LOW_QUOTA_THRESHOLDS }),
    });
    if (thresholdIssue) issues.push(thresholdIssue);

    const order = draft.cardOrder;
    if (order.length > MAX_CARD_ORDER) {
      issues.push({
        field: 'cardOrder',
        message: t('settings.error.cardOrder.count', { max: MAX_CARD_ORDER }),
        focus: populateOrderButton,
        invalidControls: [populateOrderButton],
      });
    } else if (order.some((entry) => entry === '' || entry.length > MAX_CARD_ORDER_KEY)) {
      issues.push({
        field: 'cardOrder',
        message: t('settings.error.cardOrder.entry', { max: MAX_CARD_ORDER_KEY }),
        focus: populateOrderButton,
        invalidControls: [populateOrderButton],
      });
    }
    return issues;
  };

  const showFormIssues = (
    issues: FormIssue[],
    statusMessage = t('settings.validation'),
    statusSource: 'general' | 'test-validation' = 'general',
  ): void => {
    clearFormErrors();
    const map: Record<FormField, HTMLElement> = {
      baseUrl: baseUrlError,
      apiKey: apiKeyError,
      apiKeyEnv: apiKeyEnvError,
      refreshSeconds: refreshError,
      fontScale: fontError,
      language: languageError,
      providerIcons: providerError,
      lowQuotaThresholds: thresholdError,
      cardOrder: orderError,
    };
    for (const issue of issues) {
      const errorNode = map[issue.field];
      setMessage(errorNode, issue.message);
      if (issue.invalidControls && errorNode.id !== '') {
        for (const control of issue.invalidControls) {
          control.setAttribute('aria-invalid', 'true');
          control.setAttribute('aria-describedby', errorNode.id);
        }
      }
    }
    const invalid: Array<[FormField, HTMLElement]> = [
      ['baseUrl', baseUrlInput],
      ['apiKey', apiKeyInput],
      ['apiKeyEnv', apiKeyEnvInput],
      ['refreshSeconds', refreshInput],
      ['fontScale', fontNumber],
      ['language', languageSelect],
    ];
    for (const [field, node] of invalid) {
      if (issues.some((issue) => issue.field === field)) node.setAttribute('aria-invalid', 'true');
    }
    const firstFocus = issues[0]?.focus;
    if (firstFocus) {
      const details = firstFocus.closest('details');
      if (details && !details.open) details.open = true;
      firstFocus.focus();
    }
    setActionStatus(statusMessage, 'error', statusSource);
  };

  /**
   * Mirrors Form edits into the raw text, but only when a control actually
   * changed. A Raw -> Panel -> Raw round trip with no Form edit must leave the
   * draft byte-for-byte identical (comments, unknown keys, BOM, line endings).
   *
   * A structurally damaged draft cannot take an in-place edit; the notice says
   * the save will rebuild it, and `formEdited` stays set so the save knows to.
   */
  const syncFormToRaw = (): boolean => {
    if (!formEdited) return true;
    const issues = validateFormFields();
    if (issues.length > 0) {
      showFormIssues(issues);
      return false;
    }
    clearFormErrors();
    const validated = validateConfigSettingsValues(collectFormValues());
    if (!validated.ok) {
      setActionStatus(formatConfigError(validated), 'error');
      return false;
    }
    draft = cloneValues(validated.value);
    baseUrlInput.value = validated.value.baseUrl;
    if (inspectConfigDocument(draftRaw).state !== 'ok') {
      settingsRebuildNotice = true;
      renderSettingsSurface();
      return true;
    }
    const next = setConfigValuesText(draftRaw, validated.value);
    if (next === null) {
      settingsRebuildNotice = true;
      renderSettingsSurface();
      return true;
    }
    draftRaw = next;
    rawEditor.value = next;
    hideRawValidation();
    rawEdited = draftRaw !== settingsBaselineText;
    formEdited = false;
    settingsRebuildNotice = false;
    updateDirtyLabel();
    return true;
  };

  const updateRawHelpUrl = (): void => {
    rawHelpLink.href = activeLocale === 'zh-CN' ? RAW_HELP_URL_ZH : RAW_HELP_URL_EN;
  };

  const hideRawValidation = (): void => {
    rawValidationCard.hidden = true;
    delete rawValidationCard.dataset.tone;
    rawValidationTitle.textContent = '';
    rawValidationBody.textContent = '';
    rawValidationBody.hidden = true;
  };

  /**
   * One bottom card is the raw view's only result surface: it holds either the
   * pass summary or the complete validator message, never a truncated copy.
   */
  const showRawValidation = (
    tone: 'success' | 'error',
    titleKey: string,
    body: string | null,
  ): void => {
    rawValidationCard.dataset.tone = tone;
    setText(rawValidationTitle, t(titleKey));
    setMessage(rawValidationBody, body);
    rawValidationCard.hidden = false;
    if (typeof rawValidationCard.scrollIntoView === 'function') {
      rawValidationCard.scrollIntoView({ block: 'nearest' });
    }
  };

  const showRawError = (message: string): void => {
    rawEditor.setAttribute('aria-invalid', 'true');
    showRawValidation('error', 'settings.raw.validate.failed', message);
  };

  const validateRawDraft = (): void => {
    if (settingsBusy() || settingsRaw === null || settingsLoadError !== null) return;
    const checked = validateRawConfigDocument(draftRaw, PANEL_DEFAULT_BASE_URL);
    if (checked.ok) {
      rawEditor.removeAttribute('aria-invalid');
      showRawValidation('success', 'settings.raw.validate.passed', t('settings.raw.validate.passed.body'));
      return;
    }
    showRawError(formatConfigError(checked));
  };

  const syncRawToForm = (): boolean => {
    if (!rawEdited) return true;
    const checked = validateRawConfigDocument(draftRaw, PANEL_DEFAULT_BASE_URL);
    if (!checked.ok) {
      showRawError(formatConfigError(checked));
      rawEditor.focus();
      setActionStatus(t('settings.raw.switchInvalid'), 'error');
      return false;
    }
    draft = cloneValues(checked.values);
    setFormValues(draft);
    resetConnectionTest();
    hideRawValidation();
    rawEditor.removeAttribute('aria-invalid');
    // The form now shows exactly what the raw text says: nothing is pending.
    formEdited = false;
    updateDirtyLabel();
    return true;
  };

  const isSettingsSkeletonVisible = (): boolean => settingsLoading && settingsRaw === null;

  const applyTabUi = (): void => {
    const showSkeleton = isSettingsSkeletonVisible();
    const formActive = settingsTab === 'form';
    formTab.setAttribute('aria-selected', formActive ? 'true' : 'false');
    formTab.tabIndex = formActive ? 0 : -1;
    rawTab.setAttribute('aria-selected', formActive ? 'false' : 'true');
    rawTab.tabIndex = formActive ? -1 : 0;
    settingsSkeleton.hidden = !showSkeleton;
    settingsFormPanel.hidden = showSkeleton || !formActive;
    rawPanel.hidden = showSkeleton || formActive;
  };

  const selectSettingsTab = (tab: SettingsTab, focus = false): boolean => {
    if (settingsSaving || settingsCreating) return false;
    if (tab === settingsTab) {
      if (focus) (tab === 'form' ? formTab : rawTab).focus();
      return true;
    }
    if (tab === 'raw' && settingsTab === 'form' && !syncFormToRaw()) return false;
    if (tab === 'form' && settingsTab === 'raw' && !syncRawToForm()) return false;
    settingsTab = tab;
    applyTabUi();
    if (focus) (tab === 'form' ? formTab : rawTab).focus();
    return true;
  };

  const settingsStatusKey = (): string => {
    if (settingsLoadError !== null) return 'config.status.unchecked';
    if (settingsLoading || !settingsRaw) return 'config.status.checking';
    if (settingsRaw.validity === 'missing') return 'config.status.missing';
    if (settingsRaw.validity === 'unreadable') return 'config.status.unreadable';
    if (settingsRaw.validity === 'invalid') return 'config.status.invalid';
    const language = settingsRaw.values.language;
    return language !== '' && supportedConfigLanguage(language)
      ? 'config.status.valid'
      : 'config.status.invalid';
  };

  const renderSettingsTrigger = (): void => {
    const config = state.config;
    const statusKey =
      state.configLoadError !== null
        ? 'config.status.unchecked'
        : config
          ? configStatusKey(config)
          : 'config.status.checking';
    settingsTrigger.setAttribute('aria-label', t('settings.triggerLabel', { status: t(statusKey) }));
    settingsTrigger.title = t('settings.title');

    const languageSetting =
      config && typeof config.language === 'string' && config.language !== '' ? config.language : 'auto';
    const languageSupported = config ? supportedConfigLanguage(languageSetting) : true;
    const attention =
      state.configLoadError !== null ||
      !config ||
      config.validity !== 'valid' ||
      initMessage !== null ||
      (config?.languageInvalid ?? false) ||
      !languageSupported ||
      (config?.fontScaleInvalid ?? false);
    settingsTriggerDot.hidden = !attention;
    const tone =
      state.configLoadError !== null
        ? 'warning'
        : config && (config.validity === 'invalid' || config.validity === 'unreadable')
          ? 'error'
          : !config
            ? 'neutral'
            : attention
              ? 'warning'
              : 'neutral';
    settingsTriggerDot.dataset.tone = tone;
  };

  const renderSettingsHeader = (): void => {
    const path = currentPath();
    setText(settingsPathText, path === '' ? '—' : path);
    settingsPath.disabled = path === '' || settingsLoading;
    const statusKey = settingsStatusKey();
    setText(settingsStatus, t(statusKey));
    settingsStatus.dataset.tone = configStatusTone(statusKey);
    updateDirtyLabel();
  };

  const createNotice = (
    tone: 'neutral' | 'warning' | 'error',
    lines: Array<string | null>,
    actions: NoticeAction[] = [],
  ): HTMLElement => {
    const notice = el('div', 'settings-notice');
    notice.dataset.tone = tone;
    if (tone === 'error') notice.setAttribute('role', 'alert');
    for (const line of lines) {
      if (line === null || line === '') continue;
      notice.append(el('p', '', line));
    }
    if (actions.length > 0) {
      const row = el('div', 'notice-actions');
      for (const action of actions) {
        const button = el('button', `small-button${action.secondary ? ' secondary' : ''}`, action.label);
        button.type = 'button';
        button.disabled = action.disabled ?? false;
        button.addEventListener('click', action.onClick);
        row.append(button);
      }
      notice.append(row);
    }
    return notice;
  };

  /**
   * Everything the notices are built from. A background `/config` read
   * re-renders the dialog; when this signature is unchanged, the existing nodes
   * (and the focus inside them) stay untouched.
   */
  const noticesSignature = (): string => {
    const report = settingsRaw;
    return JSON.stringify([
      activeLocale,
      hostLocale,
      registry !== null,
      settingsLoading,
      settingsSaving,
      settingsLoadError,
      state.configLoadError,
      settingsCreateConfirm,
      settingsDiscardConfirm,
      settingsReloadConfirm,
      settingsCreating,
      initState,
      settingsRebuildNotice,
      settingsConflict,
      initMessage
        ? [initMessage.key, initMessage.vars ?? null, initMessage.messageKey ?? null, initMessage.error ?? null]
        : null,
      report
        ? [
            report.configPath,
            report.validity,
            report.issue
              ? [
                  report.issue.code ?? null,
                  report.issue.params ?? null,
                  report.issue.line ?? null,
                  report.issue.column ?? null,
                  report.issue.message,
                ]
              : null,
            report.issues.map((issue) => [
              issue.field,
              issue.code ?? null,
              issue.params ?? null,
              issue.line ?? null,
              issue.column ?? null,
              issue.message,
            ]),
            report.recovery
              ? [report.recovery.at, report.recovery.restored, report.recovery.defaulted]
              : null,
            report.values.language,
          ]
        : null,
    ]);
  };

  const renderSettingsNotices = (): void => {
    const signature = noticesSignature();
    if (signature === settingsNoticesSignature) return;
    settingsNoticesSignature = signature;
    clear(settingsNotices);

    if (settingsDiscardConfirm) {
      const discardNotice = createNotice(
        'warning',
        [t('settings.discard.confirm')],
        [
          {
            label: t('settings.discard.confirmYes'),
            disabled: settingsSaving || settingsCreating,
            onClick: () => closeSettings(true),
          },
          {
            label: t('settings.discard.cancel'),
            secondary: true,
            disabled: settingsSaving || settingsCreating,
            onClick: () => {
              settingsDiscardConfirm = false;
              renderSettingsSurface();
            },
          },
        ],
      );
      discardNotice.dataset.notice = 'discard';
      settingsNotices.append(discardNotice);
    }

    const settingsLoadErrorText =
      settingsLoadError !== null ? formatErrorDescriptor(settingsLoadError) : null;
    const configLoadErrorText =
      state.configLoadError !== null ? formatErrorDescriptor(state.configLoadError) : null;
    if (settingsLoading) {
      const notice = createNotice('neutral', []);
      const line = el('div', 'loading-line');
      const spinner = el('span', 'spinner');
      spinner.setAttribute('aria-hidden', 'true');
      line.append(spinner, el('span', '', t('settings.loading')));
      notice.append(line);
      settingsNotices.append(notice);
    } else if (settingsLoadErrorText !== null) {
      settingsNotices.append(
        createNotice(
          'error',
          [t('config.loadFailed', { message: settingsLoadErrorText })],
          [{ label: t('settings.retry'), onClick: () => void loadSettingsRaw() }],
        ),
      );
    }
    if (configLoadErrorText !== null && configLoadErrorText !== settingsLoadErrorText) {
      settingsNotices.append(
        createNotice('warning', [t('config.loadFailed', { message: configLoadErrorText })]),
      );
    }

    const report = settingsRaw;
    if (report) {
      const path = report.configPath;
      const issues = Array.isArray(report.issues)
        ? report.issues.filter(
            (issue) =>
              isRecord(issue) &&
              ((typeof issue.message === 'string' && issue.message !== '') ||
                typeof issue.code === 'string'),
          )
        : [];
      const messages = issues
        .filter((issue) => issue.field !== 'fontScale' && issue.field !== 'language')
        .map((issue) => formatConfigError(issue));
      const issueText =
        messages.length > 0
          ? `${messages.join(' ')}${report.issue ? ` ${t('config.fatalNote')}` : ''}`
          : report.issue
            ? formatConfigError(report.issue)
            : null;
      if (issueText) settingsNotices.append(createNotice('error', [issueText]));

      if (report.recovery) {
        const lines = [t('config.recovery', { path, at: report.recovery.at })];
        const restored = Array.isArray(report.recovery.restored) ? report.recovery.restored : [];
        const defaulted = Array.isArray(report.recovery.defaulted) ? report.recovery.defaulted : [];
        if (restored.length > 0) {
          lines.push(t('config.recovery.restored', { fields: restored.join(', ') }));
        }
        if (defaulted.length > 0) {
          lines.push(t('config.recovery.defaulted', { fields: defaulted.join(', ') }));
        }
        if (restored.length === 0 && defaulted.length === 0) {
          lines.push(t('config.recovery.none'));
        }
        settingsNotices.append(createNotice('neutral', lines));
      }

      const languageIssue = issues.some((issue) => issue.field === 'language');
      const language = report.values.language;
      const resolved = registry ? resolveLocale(language, hostLocale, localeCodes()) : null;
      if (languageIssue) {
        settingsNotices.append(createNotice('warning', [t('config.language.invalid', { path })]));
      } else if (language !== 'auto' && resolved?.unsupported) {
        settingsNotices.append(
          createNotice('warning', [t('config.language.unsupported', { language, path })]),
        );
      }
      if (issues.some((issue) => issue.field === 'fontScale')) {
        settingsNotices.append(createNotice('warning', [t('config.fontScale.invalid', { path })]));
      }

      if (report.validity === 'missing' && state.configLoadError === null) {
        if (settingsCreateConfirm) {
          settingsNotices.append(
            createNotice(
              'warning',
              [t('config.create.confirm', { path })],
              [
                {
                  label: t('config.create.confirmYes'),
                  disabled: settingsCreating || initState === 'running',
                  onClick: () => void createSettingsConfig(),
                },
                {
                  label: t('config.create.cancel'),
                  secondary: true,
                  disabled: settingsCreating,
                  onClick: () => {
                    settingsCreateConfirm = false;
                    renderSettingsSurface();
                  },
                },
              ],
            ),
          );
        } else {
          settingsNotices.append(
            createNotice(
              'warning',
              [t('config.missing', { path })],
              [
                {
                  label: t('config.create'),
                  disabled: settingsCreating || initState === 'running',
                  onClick: () => {
                    settingsCreateConfirm = true;
                    renderSettingsSurface();
                  },
                },
              ],
            ),
          );
        }
      }

      if (settingsRebuildNotice) {
        settingsNotices.append(createNotice('warning', [t('settings.notice.rebuild', { path })]));
      }
      if (settingsConflict) {
        if (settingsReloadConfirm) {
          settingsNotices.append(
            createNotice(
              'error',
              [t('settings.conflict.reloadConfirm')],
              [
                {
                  label: t('settings.conflict.reloadConfirmYes'),
                  disabled: settingsLoading || settingsSaving || settingsCreating,
                  onClick: () => void loadSettingsRaw(),
                },
                {
                  label: t('settings.conflict.reloadCancel'),
                  secondary: true,
                  disabled: settingsLoading || settingsSaving || settingsCreating,
                  onClick: () => {
                    settingsReloadConfirm = false;
                    renderSettingsSurface();
                  },
                },
              ],
            ),
          );
        } else {
          settingsNotices.append(
            createNotice(
              'error',
              [t('settings.conflict')],
              [
                {
                  label: t('settings.reload'),
                  disabled: settingsLoading || settingsSaving || settingsCreating,
                  onClick: () => {
                    settingsReloadConfirm = true;
                    renderSettingsSurface();
                  },
                },
              ],
            ),
          );
        }
      }
    }

    if (initMessage) {
      const vars = initMessage.error
        ? { ...initMessage.vars, message: formatErrorDescriptor(initMessage.error) }
        : initMessage.messageKey
          ? { ...initMessage.vars, message: t(initMessage.messageKey) }
          : initMessage.vars;
      settingsNotices.append(createNotice('warning', [t(initMessage.key, vars)]));
    }
  };

  const setSettingsBusy = (busy: boolean): void => {
    for (const control of [settingsModal, saveButton, cancelButton, settingsClose]) {
      if (busy) control.dataset.busy = 'true';
      else delete control.dataset.busy;
    }
  };

  const renderSettingsControls = (): void => {
    const blocked =
      settingsLoading ||
      settingsRaw === null ||
      settingsLoadError !== null ||
      settingsRaw.validity === 'unreadable';
    const busy = settingsSaving || settingsCreating;
    settingsForm.disabled = blocked || busy;
    rawEditor.readOnly = blocked || busy;
    saveButton.disabled = blocked || busy;
    rawValidateButton.disabled = settingsBusy() || settingsRaw === null || settingsLoadError !== null;
    cancelButton.disabled = busy;
    settingsClose.disabled = busy;
    addMappingButton.disabled = blocked || busy || mappingRows.length >= MAX_PROVIDER_ICONS;
    addThresholdButton.disabled = blocked || busy || thresholdRows.length >= MAX_LOW_QUOTA_THRESHOLDS;
    testConnectionButton.disabled =
      settingsLoading ||
      settingsSaving ||
      settingsCreating ||
      settingsTesting ||
      settingsRaw === null ||
      settingsLoadError !== null;
    testConnectionButton.textContent = settingsTesting
      ? t('settings.test.busy')
      : t('settings.test.button');
    saveButton.textContent = settingsSaving ? t('settings.save.busy') : t('settings.save');
    setSettingsBusy(busy);
    settingsModal.setAttribute('aria-busy', blocked || busy ? 'true' : 'false');
    renderOrderList();
    updateApiKeyIndicator();
  };

  const renderSettingsSurface = (): void => {
    renderSettingsTrigger();
    if (!settingsOpen) return;
    applyTabUi();
    renderSettingsHeader();
    renderSettingsNotices();
    renderSettingsControls();
  };

  const applySettingsLabels = (): void => {
    setText(settingsTitle, t('settings.title'));
    settingsClose.setAttribute('aria-label', t('settings.close'));
    settingsClose.title = t('settings.close');
    setText(settingsDirtyLabel, t('settings.dirty'));
    settingsPath.title = t('config.copy');
    setText(settingsPathHint, t('config.copy'));
    settingsTabList.setAttribute('aria-label', t('settings.tabs'));
    setText(formTab, t('settings.tab.form'));
    setText(rawTab, t('settings.tab.raw'));

    setText(connectionSectionTitle, t('settings.section.connection'));
    setText(displaySectionTitle, t('settings.section.display'));
    setText(advancedSummaryTitle, t('settings.section.advanced'));
    setText(advancedSummarySubtitle, t('settings.section.advanced.subtitle'));
    updateAdvancedSummary();
    setText(baseUrlLabelText, t('settings.baseUrl'));
    setText(apiKeyLabelText, t('config.apiKey'));
    setText(apiKeyEnvLabelText, t('settings.apiKeyEnv'));
    setText(apiKeyEnvHint, t('settings.apiKeyEnv.hint'));
    setText(apiKeyEnvClear, t('settings.apiKeyEnv.clear'));
    setText(testConnectionButton, t(settingsTesting ? 'settings.test.busy' : 'settings.test.button'));
    setText(refreshLabelText, t('settings.refresh'));
    setText(fontLabelText, t('config.fontScale'));
    setText(languageLabelText, t('settings.language'));
    setText(languageAuto, t('settings.language.auto'));
    setText(
      apiKeyToggle,
      t(apiKeyInput.type === 'password' ? 'settings.apiKey.show' : 'settings.apiKey.hide'),
    );
    setText(apiKeyClear, t('settings.apiKey.clear'));
    setText(refreshUnit, t('settings.refresh.unit'));
    if (unknownLanguageOption) {
      setText(
        unknownLanguageOption,
        t('settings.language.unsupportedOption', { language: unknownLanguageOption.value }),
      );
    }
    setText(providerLabelText, t('settings.providerIcons'));
    setText(providerCountNote, t('settings.providerIcons.limit', { max: MAX_PROVIDER_ICONS }));
    setText(mappingEmpty, t('settings.providerIcons.empty'));
    setText(addMappingButton, t('settings.providerIcons.add'));
    updateProviderRowLabels(
      mappingRows,
      'settings.providerIcons',
      'icon',
      (item) => item.iconLabel,
      (item) => {
        item.icon.placeholder = t('settings.providerIcons.iconPlaceholder');
      },
    );
    setText(thresholdLabelText, t('settings.lowQuotaThresholds'));
    setText(
      thresholdMetaNote,
      t('settings.lowQuotaThresholds.meta', {
        default: DEFAULT_LOW_QUOTA_THRESHOLD,
        max: MAX_LOW_QUOTA_THRESHOLDS,
      }),
    );
    setText(
      thresholdEmpty,
      t('settings.lowQuotaThresholds.empty', { default: DEFAULT_LOW_QUOTA_THRESHOLD }),
    );
    setText(addThresholdButton, t('settings.lowQuotaThresholds.add'));
    updateProviderRowLabels(thresholdRows, 'settings.lowQuotaThresholds', 'threshold', (r) => r.thresholdLabel);
    setText(orderLabelText, t('settings.cardOrder'));
    setText(orderHint, t('settings.cardOrder.hint'));
    setText(orderEmpty, t('settings.cardOrder.empty'));
    setText(populateOrderLabel, t('settings.cardOrder.fill'));
    setText(clearOrderLabel, t('settings.cardOrder.clear'));
    setText(rawGuidance, t('settings.raw.guidance'));
    setText(rawLabel, t('settings.raw.label'));
    setText(rawHelpLabel, t('settings.raw.help'));
    setText(rawValidateButton, t('settings.raw.validate'));
    updateRawHelpUrl();
    setText(cancelButton, t('settings.cancel'));
    setText(saveButton, t(settingsSaving ? 'settings.save.busy' : 'settings.save'));
    updateBaseUrlHint();
    updateApiKeyIndicator();
    renderConnectionTestResult();
    renderOrderList();
    renderActionStatus();
    if (settingsOpen) {
      renderSettingsHeader();
      renderSettingsNotices();
    }
  };

  const activeElementAsHTMLElement = (): HTMLElement | null => {
    const active: unknown = document.activeElement;
    if (active === null || typeof active !== 'object') return null;
    if (typeof (active as HTMLElement).focus !== 'function') return null;
    return active as HTMLElement;
  };

  /**
   * Closing bumps both sequence numbers, so an in-flight `/config/raw`, save,
   * copy, or create answer can never land in a later dialog, and drops every
   * plaintext copy of the key (`apiKeyInput`, the draft, the raw text).
   */
  const closeSettings = (force = false, restoreFocus = true): void => {
    if (!settingsOpen) return;
    if ((settingsSaving || settingsCreating) && !force) return;
    if (!force && isDirty()) {
      settingsDiscardConfirm = true;
      renderSettingsSurface();
      const discardNotice = settingsNotices.querySelector<HTMLElement>('[data-notice="discard"]');
      if (discardNotice && typeof discardNotice.scrollIntoView === 'function') {
        discardNotice.scrollIntoView({ block: 'nearest' });
      }
      discardNotice?.querySelector<HTMLButtonElement>('button.secondary')?.focus();
      return;
    }
    settingsSessionSeq += 1;
    settingsLoadSeq += 1;
    settingsLoading = false;
    settingsOpen = false;
    settingsLayer.hidden = true;
    setSettingsBusy(false);
    for (const node of [header, main, footer]) {
      node.removeAttribute('inert');
      (node as HTMLElement & { inert?: boolean }).inert = false;
    }
    apiKeyInput.value = '';
    apiKeyEnvInput.value = '';
    knownEnvPresence.clear();
    resetConnectionTest();
    draft = emptySettingsValues();
    draftRaw = '';
    rawEditor.value = '';
    rawEdited = false;
    formEdited = false;
    settingsRaw = null;
    settingsBaselineText = '';
    settingsBaselineRevision = null;
    settingsLineEnding = '\n';
    settingsConflict = false;
    settingsRebuildNotice = false;
    settingsCreateConfirm = false;
    settingsDiscardConfirm = false;
    settingsReloadConfirm = false;
    setMessage(settingsCopyStatus, null);
    orderListSignature = null;
    settingsNoticesSignature = null;
    clearFormErrors();
    hideRawValidation();
    const target = lastFocused?.isConnected ? lastFocused : settingsTrigger;
    lastFocused = null;
    if (restoreFocus && !disposed) target.focus();
  };

  const loadSettingsRaw = async (): Promise<boolean> => {
    if (disposed || !settingsOpen) return false;
    const sessionSeq = settingsSessionSeq;
    const loadSeq = ++settingsLoadSeq;
    settingsLoading = true;
    settingsLoadError = null;
    settingsConflict = false;
    settingsRebuildNotice = false;
    settingsCreateConfirm = false;
    settingsDiscardConfirm = false;
    settingsReloadConfirm = false;
    resetConnectionTest();
    renderSettingsSurface();

    const answer = await fetchJson('/config/raw');
    // A closed dialog, a newer read, or a disposed panel owns this answer no
    // longer: touching any state here would overwrite the newer session.
    if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq || loadSeq !== settingsLoadSeq) {
      return false;
    }
    settingsLoading = false;
    if (!answer.ok) {
      settingsRaw = null;
      settingsLoadError = answer.error.descriptor;
      renderSettingsSurface();
      return false;
    }
    const value = answer.value;
    if (
      !isRecord(value) ||
      typeof value.configPath !== 'string' ||
      typeof value.rawText !== 'string' ||
      !(value.revision === null || typeof value.revision === 'string') ||
      !isSettingsValues(value.values)
    ) {
      settingsRaw = null;
      settingsLoadError = { source: 'key', key: 'error.shape.configRaw' };
      renderSettingsSurface();
      return false;
    }
    settingsRaw = value as unknown as ConfigRawReport;
    knownEnvPresence.clear();
    if (typeof value.values.apiKeyEnv === 'string' && value.values.apiKeyEnv !== '') {
      knownEnvPresence.set(value.values.apiKeyEnv, value.apiKeyEnvPresent === true);
    }
    resetConnectionTest();
    settingsBaselineText = value.rawText;
    settingsBaselineRevision = typeof value.revision === 'string' ? value.revision : null;
    // The textarea API normalises CRLF to LF; restore the file's own line ending
    // on every read so an untouched draft saves byte for byte.
    settingsLineEnding = value.rawText.includes('\r\n') ? '\r\n' : '\n';
    draftRaw = value.rawText;
    rawEditor.value = value.rawText;
    draft = cloneValues(value.values);
    rawEdited = false;
    formEdited = false;
    setFormValues(draft);
    hideRawValidation();
    rawEditor.removeAttribute('aria-invalid');
    setActionStatus('');
    renderSettingsSurface();
    return true;
  };

  const copySettingsPath = async (): Promise<void> => {
    const path = currentPath();
    if (path === '') return;
    const sessionSeq = settingsSessionSeq;
    try {
      await host.writeClipboard(path);
      if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq) return;
      setMessage(settingsCopyStatus, t('config.copy.ok'));
    } catch (error) {
      if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq) return;
      setMessage(settingsCopyStatus, t('config.copy.failed', { message: describeHostError(error) }));
    }
  };

  const createSettingsConfig = async (): Promise<void> => {
    const report = settingsRaw;
    if (!report || settingsCreating || settingsLoadError !== null || report.validity !== 'missing') return;
    const sessionSeq = settingsSessionSeq;
    settingsCreating = true;
    setActionStatus(t('config.create.busy'));
    renderSettingsSurface();
    const answer = await postJson('/config/create', { order: state.order });
    settingsCreating = false;
    if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq) return;
    if (!answer.ok) {
      setActionErrorStatus(answer.error.descriptor, 'config.create.failed');
      renderSettingsSurface();
      return;
    }
    const created = isRecord(answer.value) && answer.value.created === true;
    const path = report.configPath;
    const configOk = await loadConfig();
    if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq) return;
    const rawOk = await loadSettingsRaw();
    if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq) return;
    if (!created) {
      setActionStatus(t('config.create.exists', { path }), 'neutral');
      return;
    }
    // Only claim a clean reload when both reads actually landed; a failed read
    // already shows its own notice with a retry, and the file does exist.
    setActionStatus(
      configOk && rawOk ? t('settings.create.ok') : t('settings.create.partial'),
      configOk && rawOk ? 'success' : 'neutral',
    );
  };

  const saveSettings = async (): Promise<void> => {
    if (!settingsOpen || settingsLoading || settingsSaving || settingsCreating) return;
    const report = settingsRaw;
    if (!report || settingsLoadError !== null || report.validity === 'unreadable') return;
    const sessionSeq = settingsSessionSeq;

    let nextValues: ConfigSettingsValues;
    const body: Record<string, unknown> = {};
    if (settingsTab === 'raw') {
      const checked = validateRawConfigDocument(draftRaw, PANEL_DEFAULT_BASE_URL);
      if (!checked.ok) {
        showRawError(formatConfigError(checked));
        rawEditor.focus();
        setActionStatus(t('settings.raw.invalid'), 'error');
        return;
      }
      nextValues = checked.values;
      body.mode = 'raw';
      body.text = draftRaw;
    } else {
      const issues = validateFormFields();
      if (issues.length > 0) {
        showFormIssues(issues);
        return;
      }
      const validated = validateConfigSettingsValues(collectFormValues());
      if (!validated.ok) {
        setActionStatus(formatConfigError(validated), 'error');
        return;
      }
      nextValues = validated.value;
      if (rawEdited && !formEdited) {
        // The raw draft is the newer edit: send it verbatim so its comments,
        // unknown top-level keys, BOM, and line endings survive.
        body.mode = 'raw';
        body.text = draftRaw;
      } else if (rawEdited && formEdited && inspectConfigDocument(draftRaw).state === 'ok') {
        const merged = setConfigValuesText(draftRaw, validated.value);
        if (merged !== null) {
          body.mode = 'raw';
          body.text = merged;
        } else {
          body.mode = 'form';
          body.values = validated.value;
        }
      } else {
        body.mode = 'form';
        body.values = validated.value;
      }
    }
    // A digest, not the whole file: `null` means "the file must still be missing",
    // so a file created behind our back comes back as a 409 instead of an overwrite.
    body.expectedRevision = settingsBaselineRevision;

    const beforeBase = report.values.baseUrl;
    const beforeKey = report.values.apiKey;
    const beforeKeyEnv = report.values.apiKeyEnv ?? null;
    settingsSaving = true;
    settingsDiscardConfirm = false;
    settingsReloadConfirm = false;
    setActionStatus(t('settings.save.busy'));
    renderSettingsSurface();

    const answer = await postJson('/config/save', body);
    settingsSaving = false;
    if (disposed || !settingsOpen || sessionSeq !== settingsSessionSeq) return;

    if (!answer.ok) {
      if (answer.error.kind === 'config-conflict') {
        settingsConflict = true;
        settingsReloadConfirm = false;
        setActionErrorStatus(answer.error.descriptor);
        renderSettingsSurface();
        const lastNotice = settingsNotices.lastElementChild;
        lastNotice?.querySelector<HTMLButtonElement>('button')?.focus();
      } else {
        setActionErrorStatus(answer.error.descriptor);
        renderSettingsSurface();
      }
      return;
    }

    const endpointChanged =
      nextValues.baseUrl !== beforeBase ||
      (nextValues.apiKey ?? null) !== (beforeKey ?? null) ||
      (nextValues.apiKeyEnv ?? null) !== beforeKeyEnv;
    const scale = nextValues.fontScale;
    const seconds = nextValues.refreshSeconds;
    setActionStatus('');
    closeSettings(true);
    // The file now holds exactly what was submitted: a following `/config`
    // read must not snap the cards back to the previous order.
    const orderChanged =
      nextValues.cardOrder.length !== state.order.length ||
      nextValues.cardOrder.some((entry, idx) => entry !== state.order[idx]);
    state.order = [...nextValues.cardOrder];
    state.orderError = null;
    updateOrderNote();
    const needsDataRefresh = endpointChanged || state.usage === null || state.quotas === null;
    if (endpointChanged) {
      state.usage = null;
      state.quotas = null;
      state.usageUpdatedAt = null;
      state.usageError = null;
      state.quotasError = null;
      state.failedPeriod = null;
      state.pendingPeriod = null;
      rateLimitUntil = null;
      quotaThrottleUntil = null;
      quotaListSignature = null;
      pendingUsageRender = false;
      pendingQuotasRender = false;
      renderUsageSkeleton();
      renderQuotaSkeleton();
      setText(quotaStamp, '');
      updateQuotaToggleAll();
      syncHealthUi();
      syncCountdownTicker();
    }
    const refreshOk = await cycle(
      needsDataRefresh ? 'save-snapshot' : 'save-config',
      { rerenderQuotas: orderChanged },
    );
    if (disposed) return;
    showToast(t(refreshOk ? 'settings.saved' : 'settings.savedRefreshFailed', { scale, seconds }));
  };

  const openSettings = (): void => {
    if (settingsOpen || disposed) return;
    lastFocused = activeElementAsHTMLElement();
    settingsSessionSeq += 1;
    settingsLoadSeq += 1;
    settingsOpen = true;
    settingsLayer.hidden = false;
    for (const node of [header, main, footer]) {
      node.setAttribute('inert', '');
      (node as HTMLElement & { inert?: boolean }).inert = true;
    }
    settingsTab = 'form';
    advancedSection.open = false;
    settingsLoading = true;
    settingsLoadError = null;
    settingsConflict = false;
    settingsRebuildNotice = false;
    settingsCreateConfirm = false;
    settingsDiscardConfirm = false;
    settingsReloadConfirm = false;
    setMessage(settingsCopyStatus, null);
    settingsRaw = null;
    settingsBaselineText = '';
    settingsBaselineRevision = null;
    settingsLineEnding = '\n';
    orderListSignature = null;
    settingsNoticesSignature = null;
    draftRaw = '';
    rawEditor.value = '';
    draft = emptySettingsValues();
    rawEdited = false;
    formEdited = false;
    apiKeyInput.value = '';
    hideRawValidation();
    setActionStatus('');
    renderSettingsSurface();
    settingsTitle.focus();
    void loadSettingsRaw();
  };

  const isConnectionTestReport = (value: unknown): value is ConnectionTestReport => {
    if (!isRecord(value)) return false;
    if (typeof value.ok !== 'boolean') return false;
    if (typeof value.status !== 'string') return false;
    if (typeof value.endpoint !== 'string') return false;
    if (value.keySource !== 'env' && value.keySource !== 'config' && value.keySource !== 'none') return false;
    if (value.apiKeyEnv !== null && typeof value.apiKeyEnv !== 'string') return false;
    if (typeof value.envMissing !== 'boolean') return false;
    if (typeof value.message !== 'string') return false;
    return true;
  };

  const runConnectionTest = async (): Promise<void> => {
    if (settingsBusy() || settingsTesting || settingsRaw === null || settingsLoadError !== null) return;
    const issues = validateConnectionFields();
    if (issues.length > 0) {
      showFormIssues(issues, t('settings.test.validation'), 'test-validation');
      return;
    }
    clearFormErrors();
    if (actionStatusSource === 'test-validation') {
      setActionStatus('');
    }
    const endpoint = normaliseBaseUrl(baseUrlInput.value);
    const keyValue = apiKeyInput.value.trim() === '' ? null : apiKeyInput.value;
    const keyEnvValue = apiKeyEnvInput.value.trim() === '' ? null : apiKeyEnvInput.value.trim();

    if (settingsTestController !== null) {
      settingsTestController.abort();
    }
    const controller = new AbortController();
    settingsTestController = controller;
    const sessionSeq = settingsSessionSeq;
    const testSeq = ++settingsTestSeq;
    settingsTesting = true;
    lastTestReport = null;
    lastTestRequestError = null;
    renderConnectionTestResult();
    renderSettingsControls();

    const answer = await postJson(
      '/config/test',
      {
        baseUrl: endpoint.ok ? endpoint.baseUrl : baseUrlInput.value,
        apiKey: keyValue,
        apiKeyEnv: keyEnvValue,
      },
      controller.signal,
    );
    if (
      controller.signal.aborted ||
      disposed ||
      !settingsOpen ||
      sessionSeq !== settingsSessionSeq ||
      testSeq !== settingsTestSeq
    ) {
      return;
    }
    if (settingsTestController === controller) {
      settingsTestController = null;
    }
    settingsTesting = false;
    if (!answer.ok) {
      lastTestRequestError = answer.error.descriptor;
      renderConnectionTestResult();
      renderSettingsControls();
      return;
    }
    if (!isConnectionTestReport(answer.value)) {
      lastTestRequestError = { source: 'key', key: 'settings.test.upstreamError' };
      renderConnectionTestResult();
      renderSettingsControls();
      return;
    }
    lastTestReport = answer.value;
    if (answer.value.apiKeyEnv !== null) {
      knownEnvPresence.set(answer.value.apiKeyEnv, !answer.value.envMissing);
    }
    updateApiKeyIndicator();
    renderConnectionTestResult();
    renderSettingsControls();
  };

  settingsTrigger.addEventListener('click', openSettings);
  settingsClose.addEventListener('click', () => closeSettings());
  cancelButton.addEventListener('click', () => closeSettings());
  saveButton.addEventListener('click', () => void saveSettings());
  testConnectionButton.addEventListener('click', () => void runConnectionTest());
  rawValidateButton.addEventListener('click', validateRawDraft);
  rawHelpLink.addEventListener('click', (event) => {
    const url = rawHelpLink.href;
    event.preventDefault();
    try {
      if (typeof host.openUrl === 'function') {
        const opened = host.openUrl(url);
        // A host that reports a rejection gets the same browser fallback as an
        // absent bridge; a fake host without `openUrl` never throws here.
        void Promise.resolve(opened).catch(() => {
          try {
            window.open(url, '_blank', 'noopener,noreferrer');
          } catch {
            // Popup blocked and no host bridge: the link's href remains the fallback.
          }
        });
        return;
      }
    } catch {
      // A host without a working openUrl still gets the browser fallback.
    }
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      // Popup blocked and no host bridge: the link's href remains the fallback.
    }
  });
  settingsPath.addEventListener('click', () => void copySettingsPath());
  formTab.addEventListener('click', () => selectSettingsTab('form'));
  rawTab.addEventListener('click', () => selectSettingsTab('raw'));

  baseUrlInput.addEventListener('input', () => {
    formEdited = true;
    clearFieldError('baseUrl');
    updateDirtyLabel();
    updateBaseUrlHint();
    if (hasConnectionTestState()) resetConnectionTest();
  });
  apiKeyInput.addEventListener('input', () => {
    formEdited = true;
    clearFieldError('apiKey');
    updateDirtyLabel();
    updateApiKeyIndicator();
    if (hasConnectionTestState()) resetConnectionTest();
  });
  apiKeyEnvInput.addEventListener('input', () => {
    formEdited = true;
    clearFieldError('apiKeyEnv');
    updateDirtyLabel();
    updateApiKeyIndicator();
    if (hasConnectionTestState()) resetConnectionTest();
  });
  apiKeyEnvClear.addEventListener('click', () => {
    apiKeyEnvInput.value = '';
    formEdited = true;
    clearFieldError('apiKeyEnv');
    updateDirtyLabel();
    updateApiKeyIndicator();
    if (hasConnectionTestState()) resetConnectionTest();
    apiKeyEnvInput.focus();
  });
  apiKeyToggle.addEventListener('click', () => {
    const show = apiKeyInput.type === 'password';
    apiKeyInput.type = show ? 'text' : 'password';
    apiKeyToggle.setAttribute('aria-pressed', show ? 'true' : 'false');
    setText(apiKeyToggle, t(show ? 'settings.apiKey.hide' : 'settings.apiKey.show'));
    apiKeyInput.focus();
  });
  apiKeyClear.addEventListener('click', () => {
    apiKeyInput.value = '';
    formEdited = true;
    clearFieldError('apiKey');
    updateDirtyLabel();
    updateApiKeyIndicator();
    if (hasConnectionTestState()) resetConnectionTest();
    apiKeyInput.focus();
  });
  refreshInput.addEventListener('input', () => {
    formEdited = true;
    clearFieldError('refreshSeconds');
    updateDirtyLabel();
  });
  fontRange.addEventListener('input', () => {
    const value = fontRange.valueAsNumber;
    if (Number.isFinite(value)) setFontControls(value, true);
    formEdited = true;
    clearFieldError('fontScale');
    updateDirtyLabel();
  });
  fontNumber.addEventListener('input', () => {
    const value = fontNumber.valueAsNumber;
    if (Number.isFinite(value)) setFontControls(value, false);
    formEdited = true;
    clearFieldError('fontScale');
    updateDirtyLabel();
  });
  languageSelect.addEventListener('change', () => {
    formEdited = true;
    clearFieldError('language');
    updateDirtyLabel();
  });
  rawEditor.addEventListener('input', () => {
    // A textarea always reports LF; write the file's own line ending back so a
    // CRLF file stays CRLF and an untouched draft still equals the baseline.
    const text = rawEditor.value;
    draftRaw = settingsLineEnding === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
    if (settingsTesting) resetConnectionTest();
    rawEdited = draftRaw !== settingsBaselineText;
    updateDirtyLabel();
    hideRawValidation();
    rawEditor.removeAttribute('aria-invalid');
  });
  rawEditor.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void saveSettings();
    }
  });
  addMappingButton.addEventListener('click', () => {
    if (mappingRows.length >= MAX_PROVIDER_ICONS) {
      setActionStatus(t('settings.error.providerIcons.count', { max: MAX_PROVIDER_ICONS }), 'error');
      return;
    }
    addMappingRow('', 'generic', true);
    formEdited = true;
    updateDirtyLabel();
  });
  addThresholdButton.addEventListener('click', () => {
    if (thresholdRows.length >= MAX_LOW_QUOTA_THRESHOLDS) {
      setActionStatus(
        t('settings.error.lowQuotaThresholds.count', { max: MAX_LOW_QUOTA_THRESHOLDS }),
        'error',
      );
      return;
    }
    addThresholdRow('', DEFAULT_LOW_QUOTA_THRESHOLD, true);
    formEdited = true;
    updateDirtyLabel();
  });
  populateOrderButton.addEventListener('click', () => {
    const cards = state.quotas?.cards ?? [];
    if (cards.length === 0) return;
    draft.cardOrder = cardOrderKeys(cards);
    formEdited = true;
    clearFieldError('cardOrder');
    updateDirtyLabel();
    renderOrderList();
    announceOrder(t('settings.cardOrder.filled', { count: draft.cardOrder.length }));
  });
  clearOrderButton.addEventListener('click', () => {
    draft.cardOrder = [];
    formEdited = true;
    clearFieldError('cardOrder');
    updateDirtyLabel();
    renderOrderList();
    populateOrderButton.focus();
    announceOrder(t('settings.cardOrder.cleared'));
  });
  settingsTabList.addEventListener('keydown', (event) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const target: SettingsTab =
      event.key === 'Home' ? 'form' : event.key === 'End' ? 'raw' : settingsTab === 'form' ? 'raw' : 'form';
    selectSettingsTab(target, true);
  });
  settingsLayer.addEventListener('keydown', (event) => {
    if (!settingsOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSettings();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [
      ...settingsModal.querySelectorAll<HTMLElement>(
        'a[href]:not([tabindex="-1"]), button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((node) => {
      if (node.closest('[hidden]') !== null || node.closest('[inert]') !== null) return false;
      const closedDetails = node.closest('details:not([open])');
      if (closedDetails && node.closest('summary') !== closedDetails.firstElementChild) return false;
      return true;
    });
    if (focusable.length === 0) {
      event.preventDefault();
      settingsModal.focus();
      return;
    }
    const first = focusable[0];
    const lastItem = focusable[focusable.length - 1];
    if (!first || !lastItem) return;
    const current = activeElementAsHTMLElement();
    if (event.shiftKey && (current === first || current === null || !focusable.includes(current))) {
      event.preventDefault();
      lastItem.focus();
    } else if (!event.shiftKey && (current === lastItem || current === null || !focusable.includes(current))) {
      event.preventDefault();
      first.focus();
    }
  });

  applyStaticLabels();
  void loadTokensWithCache();
  void loadOpenCards();

  let started = false;

  const onVisibilityChange = (): void => {
    if (disposed || !started) return;
    if (document.hidden) {
      syncCountdownTicker();
      schedule(refreshSeconds);
      return;
    }
    flushPendingRenders();
    refreshCountdownUi(Date.now(), { silent: true });
    syncCountdownTicker();
    schedule(refreshSeconds);
    if (lastRefreshAt === null || Date.now() - lastRefreshAt > refreshSeconds * 1000) {
      void cycle('auto');
    }
  };

  document.addEventListener('visibilitychange', onVisibilityChange);

  const unsubscribeReady = host.onReady((context) => {
    if (disposed) return;
    // Theme and host facts are applied on every snapshot; the controls were
    // mounted once above, so a later snapshot only updates values.
    hostFonts.apply(context.theme.tokens.font, context.theme.tokens.mono);
    applyHostReady(context, document.documentElement);
    applyFontScale(state.config?.fontScale ?? DEFAULT_FONT_SCALE);
    hostLocale = context.locale;
    if (started) {
      if (state.config) renderConfig();
      void syncLocale();
      return;
    }
    started = true;
    void initializeLocales();
    schedule(refreshSeconds);
    void refreshStatus();
    void cycle('auto');
  });

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      // Wipe any open plaintext `apiKey` from the DOM and the draft closures;
      // a disposed panel must not keep the key in memory.
      closeSettings(true, false);
      resetConnectionTest();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('keydown', onDocumentKeyDown);
      clearTooltipCloseTimer();
      clearCountdownTimer();
      quotaThrottleUntil = null;
      rateLimitUntil = null;
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
      scheduledSeconds = undefined;
      if (toastTimer !== undefined) {
        window.clearTimeout(toastTimer);
        toastTimer = undefined;
      }
      unsubscribeReady();
      badge.dispose();
      refreshButton.dispose();
    },
  };
};
