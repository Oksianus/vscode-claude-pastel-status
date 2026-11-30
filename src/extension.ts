import * as vscode from 'vscode';
import { readCredentials, refreshCredentialsFile, resolveClaudeHome } from './credentials';
import { UsageApiError, fetchUsage } from './usageApi';
import { readLocalUsage } from './localUsage';
import { fetchServiceStatus } from './serviceStatus';
import { ServiceStatus, UsageSnapshot, UsageWindow } from './types';
import { escapeHtml, fmtDateTime, fmtShortDateTime, fmtPercent, fmtTokens, fmtUntil, titleCase } from './format';
import { Tone, colorBar, fillColor, span, textColor } from './palette';
import { PanelState, showDetailsPanel, updateDetailsPanel } from './detailsPanel';

const SEEN_INCIDENTS_KEY = 'claudeStatus.seenIncidents';
/** Shared by every VS Code window, so only one of them calls the usage endpoint per interval. */
const SHARED_USAGE_KEY = 'claudeStatus.sharedUsage';
const STALE_OK_MS = 15 * 60 * 1000;
const STALE_OK_RATE_LIMITED_MS = 60 * 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

interface SharedUsage {
  snapshot?: string; // JSON of UsageSnapshot (dates as ISO strings)
  fetchedAt?: number;
  backoffUntil?: number;
  backoffMs?: number;
  lastError?: string;
}

let usageItem: vscode.StatusBarItem;
let serviceItem: vscode.StatusBarItem;
let timer: NodeJS.Timeout | undefined;
let tickTimer: NodeJS.Timeout | undefined;
let refreshing = false;
let ctx: vscode.ExtensionContext;

let lastUsage: UsageSnapshot | undefined;
let usageError: string | undefined;
let lastService: ServiceStatus | undefined;
let serviceError: string | undefined;

function cfg() {
  const c = vscode.workspace.getConfiguration('claudeStatus');
  return {
    source: c.get<'auto' | 'api' | 'local'>('source', 'auto'),
    compact: c.get<boolean>('compactStatusBar', false),
    alignment: c.get<'left' | 'right'>('statusBarAlignment', 'left'),
    claudeHome: resolveClaudeHome(c.get<string>('claudeHome', '')),
    interval: Math.max(60, c.get<number>('refreshIntervalSeconds', 300)),
    warn: c.get<number>('warningThreshold', 80),
    error: c.get<number>('errorThreshold', 95),
    serviceMode: c.get<'always' | 'issuesOnly' | 'off'>('serviceStatus', 'always'),
    statusUrl: c.get<string>('serviceStatusUrl', 'https://status.claude.com'),
    notify: c.get<boolean>('notifyOnIncident', true),
    refreshToken: c.get<boolean>('refreshExpiredToken', false),
  };
}

function color(id: 'ok' | 'info' | 'warning' | 'error' | 'accent' | 'muted'): vscode.ThemeColor {
  return new vscode.ThemeColor(`claudeStatus.${id}`);
}

function tierColor(p: number, warn: number, err: number): vscode.ThemeColor {
  return color(p >= err ? 'error' : p >= warn ? 'warning' : 'ok');
}

function createItems(): void {
  const { alignment } = cfg();
  const align = alignment === 'right' ? vscode.StatusBarAlignment.Right : vscode.StatusBarAlignment.Left;
  usageItem?.dispose();
  serviceItem?.dispose();
  usageItem = vscode.window.createStatusBarItem('claudeStatus.usage', align, 100);
  usageItem.name = 'Claude Usage';
  usageItem.command = 'claudeStatus.showUsage';
  serviceItem = vscode.window.createStatusBarItem('claudeStatus.service', align, 99);
  serviceItem.name = 'Claude Service Status';
  serviceItem.command = 'claudeStatus.openStatusPage';
  ctx.subscriptions.push(usageItem, serviceItem);
}

// ---------- data ----------

function sentence(s: string): string {
  const t = s.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

function readShared(): SharedUsage {
  return ctx.globalState.get<SharedUsage>(SHARED_USAGE_KEY) ?? {};
}

function writeShared(patch: Partial<SharedUsage>): void {
  void ctx.globalState.update(SHARED_USAGE_KEY, { ...readShared(), ...patch });
}

function reviveSnapshot(json: string | undefined): UsageSnapshot | undefined {
  if (!json) {
    return undefined;
  }
  try {
    const o = JSON.parse(json) as UsageSnapshot & { capturedAt: string; windows: (UsageWindow & { resetsAt?: string })[] };
    return {
      ...o,
      capturedAt: new Date(o.capturedAt),
      windows: o.windows.map((w) => ({ ...w, resetsAt: w.resetsAt ? new Date(w.resetsAt) : undefined })),
    };
  } catch {
    return undefined;
  }
}

/**
 * @param manual true when the user pressed Refresh: skips the shared "fresh enough" cache,
 *               but still respects a rate-limit backoff so we don't make a 429 worse.
 */
async function loadUsage(manual = false): Promise<void> {
  const c = cfg();
  if (c.source === 'local') {
    lastUsage = await readLocalUsage(c.claudeHome);
    usageError = undefined;
    return;
  }
  const now = Date.now();
  const shared = readShared();
  const sharedSnap = reviveSnapshot(shared.snapshot);

  // Another window (or an earlier tick) fetched recently: reuse it instead of calling the endpoint again.
  if (!manual && sharedSnap && shared.fetchedAt && now - shared.fetchedAt < c.interval * 1000 * 0.9) {
    lastUsage = sharedSnap;
    usageError = undefined;
    return;
  }

  let reason: string;
  let rateLimited = false;
  if (shared.backoffUntil && now < shared.backoffUntil) {
    rateLimited = true;
    reason = `${sentence(shared.lastError ?? 'The usage endpoint is rate-limiting requests.')} Next try ${fmtUntil(new Date(shared.backoffUntil), now) ?? 'soon'}.`;
  } else {
    let creds = await readCredentials(c.claudeHome);
    const canRefresh = () => c.refreshToken && !!creds && creds.source !== 'macOS Keychain';
    let refreshFailure: string | undefined;
    if (creds && canRefresh() && creds.expiresAt !== undefined && creds.expiresAt < now + 60_000) {
      try {
        creds = await refreshCredentialsFile(c.claudeHome);
      } catch (e) {
        refreshFailure = (e as Error).message;
      }
    }
    if (creds) {
      const ua = `claude-pastel-status-vscode/${ctx.extension.packageJSON.version}`;
      try {
        try {
          lastUsage = await fetchUsage(creds, ua);
        } catch (e) {
          // The token can be revoked before its expiry time: refresh once and retry.
          if ((e as UsageApiError).status !== 401 || !canRefresh() || refreshFailure) {
            throw e;
          }
          creds = await refreshCredentialsFile(c.claudeHome);
          lastUsage = await fetchUsage(creds, ua);
        }
        usageError = undefined;
        writeShared({ snapshot: JSON.stringify(lastUsage), fetchedAt: lastUsage.capturedAt.getTime(), backoffUntil: undefined, backoffMs: undefined, lastError: undefined });
        return;
      } catch (e) {
        const err = e as UsageApiError;
        reason = refreshFailure ? sentence(refreshFailure) : sentence(err.message);
        if (err.status === 429) {
          rateLimited = true;
          const backoff = Math.min(MAX_BACKOFF_MS, Math.max(err.retryAfterMs ?? 0, shared.backoffMs ? shared.backoffMs * 2 : c.interval * 2000));
          writeShared({ backoffUntil: now + backoff, backoffMs: backoff, lastError: err.message });
          reason += ` Next try ${fmtUntil(new Date(now + backoff), now) ?? 'soon'}.`;
        }
      }
    } else {
      reason = `Not logged in: no Claude Code credentials found in ${c.claudeHome}. Run \`claude\` and /login.`;
    }
  }

  // Fallback: keep the newest live snapshot (ours or another window's) while it's recent, else read local transcripts.
  const candidates = [lastUsage, sharedSnap].filter((u): u is UsageSnapshot => u?.source === 'api');
  const live = candidates.sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime())[0];
  const staleOk = rateLimited ? STALE_OK_RATE_LIMITED_MS : STALE_OK_MS;
  if (live && (c.source === 'api' || now - live.capturedAt.getTime() < staleOk)) {
    lastUsage = live;
    usageError = `${reason} Showing the snapshot from ${fmtDateTime(live.capturedAt)}.`;
    return;
  }
  if (c.source === 'api') {
    // Live-only mode: never substitute local token counts.
    lastUsage = undefined;
    usageError = reason;
    return;
  }
  try {
    const local = await readLocalUsage(c.claudeHome);
    local.fallbackReason = `Live usage unavailable: ${reason} Showing local token counts instead.`;
    lastUsage = local;
    usageError = undefined;
  } catch (e) {
    lastUsage = undefined;
    usageError = `${reason} (local fallback failed: ${(e as Error).message})`;
  }
}

async function loadService(): Promise<void> {
  const c = cfg();
  if (c.serviceMode === 'off') {
    lastService = undefined;
    serviceError = undefined;
    return;
  }
  try {
    lastService = await fetchServiceStatus(c.statusUrl);
    serviceError = undefined;
    maybeNotify(lastService);
  } catch (e) {
    serviceError = `Couldn't reach status page: ${(e as Error).message}`;
  }
}

function maybeNotify(s: ServiceStatus): void {
  if (!cfg().notify || s.incidents.length === 0) {
    return;
  }
  const seen = new Set(ctx.globalState.get<string[]>(SEEN_INCIDENTS_KEY, []));
  for (const inc of s.incidents) {
    if (seen.has(inc.id)) {
      continue;
    }
    seen.add(inc.id);
    const fn = inc.impact === 'major' || inc.impact === 'critical'
      ? vscode.window.showWarningMessage
      : vscode.window.showInformationMessage;
    fn(`Claude status: ${inc.name} (${titleCase(inc.status)})`, 'Open Status Page').then((pick) => {
      if (pick) {
        vscode.env.openExternal(vscode.Uri.parse(inc.url ?? cfg().statusUrl));
      }
    });
  }
  ctx.globalState.update(SEEN_INCIDENTS_KEY, [...seen].slice(-100));
}

async function refresh(manual = false): Promise<void> {
  if (refreshing) {
    return;
  }
  refreshing = true;
  if (!lastUsage) {
    usageItem.text = '$(sync~spin) Claude';
    usageItem.show();
  }
  try {
    await Promise.all([loadUsage(manual), loadService()]);
  } finally {
    refreshing = false;
    render();
  }
}

// ---------- rendering ----------

function barLabel(w: UsageWindow): string {
  return w.key === 'seven_day' ? '7d' : w.key === 'five_hour' ? '5h' : w.label;
}

function render(): void {
  renderUsage();
  renderService();
  updateDetailsPanel(panelState());
}

function renderUsage(): void {
  const c = cfg();
  const u = lastUsage;
  if (!u) {
    usageItem.text = '$(sparkle) Claude —';
    usageItem.color = color('muted');
    usageItem.tooltip = usageError ?? 'No Claude usage data yet.';
    usageItem.show();
    return;
  }
  const now = Date.now();
  const main = u.windows.filter((w) => w.key === 'five_hour' || w.key === 'seven_day');
  const shown = main.length ? main : u.windows.slice(0, 2);
  const stale = u.fallbackReason || usageError ? ' $(warning)' : '';

  if (u.source === 'api') {
    const maxP = Math.max(...u.windows.map((w) => w.percent ?? 0));
    if (c.compact) {
      usageItem.text = `$(sparkle) ${fmtPercent(maxP)}${stale}`;
    } else {
      usageItem.text = '$(sparkle) ' + shown
        .map((w) => {
          const r = fmtUntil(w.resetsAt, now);
          return `${barLabel(w)} ${fmtPercent(w.percent ?? 0)}${r ? ` · ${r}` : ''}`;
        })
        .join('  ') + stale;
    }
    usageItem.color = tierColor(maxP, c.warn, c.error);
  } else {
    const five = u.windows.find((w) => w.key === 'five_hour');
    if (c.compact) {
      usageItem.text = `$(sparkle) ${fmtTokens(five?.tokens ?? 0)}${stale}`;
    } else {
      usageItem.text = '$(sparkle) ' + shown
        .map((w) => {
          const r = fmtUntil(w.resetsAt, now);
          return `${barLabel(w)} ${fmtTokens(w.tokens ?? 0)}${r ? ` · ${r}` : ''}`;
        })
        .join('  ') + stale;
    }
    usageItem.color = color('info');
  }
  usageItem.tooltip = usageTooltip(u);
  usageItem.show();
}

function usageTooltip(u: UsageSnapshot): vscode.MarkdownString {
  const c = cfg();
  const now = Date.now();
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = { enabledCommands: ['claudeStatus.refresh', 'claudeStatus.showUsage', 'claudeStatus.openStatusPage'] };
  md.supportThemeIcons = true;
  md.supportHtml = true;
  const accent = textColor('accent');
  const muted = textColor('muted');
  md.appendMarkdown(`${span('$(sparkle) Claude usage', accent, true)}${u.plan ? ` ${span('· ' + escapeHtml(titleCase(u.plan)), muted)}` : ''}\n\n`);
  const warning = u.fallbackReason ?? usageError;
  if (warning) {
    md.appendMarkdown(`${span('$(warning) ' + escapeHtml(warning), textColor('warning'))}\n\n`);
  }
  md.appendMarkdown('| | | | |\n|:--|:--|--:|--:|\n');
  for (const w of u.windows) {
    const reset = w.resetsAt
      ? `${span(fmtUntil(w.resetsAt, now) ?? '', textColor('info'))} ${span(fmtShortDateTime(w.resetsAt, now), muted)}`
      : span('—', muted);
    if (w.percent !== undefined) {
      const tone = toneFor(w.percent, c.warn, c.error);
      md.appendMarkdown(`| **${escapeHtml(w.label)}** | ${colorBar(w.percent, tone)} | ${span(fmtPercent(w.percent), textColor(tone), true)} | ${reset} |\n`);
    } else {
      md.appendMarkdown(`| **${escapeHtml(w.label)}** | ${span(`${w.messages ?? 0} msgs${w.cacheReadTokens ? ` · +${fmtTokens(w.cacheReadTokens)} cached` : ''}`, muted)} | ${span(fmtTokens(w.tokens ?? 0) + ' tok', textColor('info'), true)} | ${reset} |\n`);
    }
  }
  if (u.extra) {
    const ex = u.extra;
    const credits = ex.enabled && ex.usedCredits !== undefined && ex.monthlyLimit !== undefined
      ? span(`${ex.usedCredits}/${ex.monthlyLimit} credits`, muted)
      : '';
    if (ex.enabled && ex.percent !== undefined) {
      md.appendMarkdown(`| **Extra usage** | ${colorBar(ex.percent, 'accent')} | ${span(fmtPercent(ex.percent), accent, true)} | ${credits} |\n`);
    } else {
      md.appendMarkdown(`| **Extra usage** | | ${span(ex.enabled ? 'On' : 'Off', ex.enabled ? accent : muted, true)} | ${credits} |\n`);
    }
  }
  md.appendMarkdown(`\n${span(`${u.source === 'api' ? 'Live' : 'Local transcripts'} · updated ${fmtDateTime(u.capturedAt)}`, muted)}\n\n`);
  if (lastService) {
    md.appendMarkdown(`${span(`${serviceIcon(lastService.indicator)} ${escapeHtml(lastService.description)}`, textColor(serviceTone(lastService.indicator)))}\n\n`);
  }
  md.appendMarkdown('[$(refresh) Refresh](command:claudeStatus.refresh) · [$(graph) Details](command:claudeStatus.showUsage) · [$(globe) Status page](command:claudeStatus.openStatusPage)');
  return md;
}

function toneFor(p: number, warn: number, err: number): Tone {
  return p >= err ? 'error' : p >= warn ? 'warning' : 'ok';
}

function serviceTone(ind: string): Tone {
  return ind === 'none' ? 'ok' : ind === 'major' || ind === 'critical' ? 'error' : ind === 'unknown' ? 'muted' : 'warning';
}

function serviceIcon(ind: string): string {
  switch (ind) {
    case 'none':
      return '$(pass-filled)';
    case 'minor':
    case 'maintenance':
      return '$(warning)';
    case 'major':
    case 'critical':
      return '$(error)';
    default:
      return '$(question)';
  }
}

function renderService(): void {
  const c = cfg();
  if (c.serviceMode === 'off') {
    serviceItem.hide();
    return;
  }
  const s = lastService;
  if (!s) {
    if (serviceError && c.serviceMode === 'always') {
      serviceItem.text = '$(question)';
      serviceItem.color = color('muted');
      serviceItem.tooltip = serviceError;
      serviceItem.show();
    } else {
      serviceItem.hide();
    }
    return;
  }
  if (s.indicator === 'none' && c.serviceMode === 'issuesOnly') {
    serviceItem.hide();
    return;
  }
  const labels: Record<string, string> = {
    none: '',
    minor: ' Degraded',
    major: ' Outage',
    critical: ' Major outage',
    maintenance: ' Maintenance',
    unknown: '',
  };
  serviceItem.text = `${serviceIcon(s.indicator)}${labels[s.indicator] ?? ''}`;
  serviceItem.color = color(
    s.indicator === 'none' ? 'ok' : s.indicator === 'major' || s.indicator === 'critical' ? 'error' : s.indicator === 'unknown' ? 'muted' : 'warning',
  );
  const md = new vscode.MarkdownString(undefined, true);
  md.supportThemeIcons = true;
  md.supportHtml = true;
  const muted = textColor('muted');
  md.appendMarkdown(`${span('Anthropic status', textColor('accent'), true)}\n\n`);
  md.appendMarkdown(`${span(`${serviceIcon(s.indicator)} ${escapeHtml(s.description)}`, textColor(serviceTone(s.indicator)), true)}\n\n`);
  for (const i of s.incidents.slice(0, 3)) {
    const tone: Tone = i.impact === 'major' || i.impact === 'critical' ? 'error' : 'warning';
    md.appendMarkdown(`- ${span('$(alert) ' + escapeHtml(i.name), textColor(tone), true)} ${span('· ' + escapeHtml(titleCase(i.status)), muted)}\n`);
  }
  const bad = s.components.filter((x) => x.status !== 'operational');
  if (bad.length) {
    md.appendMarkdown('\n');
    for (const b of bad) {
      const tone: Tone = b.status.includes('outage') ? 'error' : 'warning';
      md.appendMarkdown(`- ${span('●', fillColor(tone))} ${escapeHtml(b.name)} ${span('· ' + escapeHtml(titleCase(b.status)), muted)}\n`);
    }
  } else if (s.components.length) {
    md.appendMarkdown(`${span('●', fillColor('ok'))} ${span(`All ${s.components.length} components operational`, muted)}\n`);
  }
  md.appendMarkdown(`\n\n${span(`Checked ${fmtDateTime(s.capturedAt)} · click to open the status page`, muted)}`);
  serviceItem.tooltip = md;
  serviceItem.show();
}

function panelState(): PanelState {
  const c = cfg();
  return {
    usage: lastUsage,
    usageError,
    service: lastService,
    serviceError: c.serviceMode === 'off' ? undefined : serviceError,
    warn: c.warn,
    error: c.error,
    statusUrl: c.statusUrl,
  };
}

function schedule(): void {
  if (timer) {
    clearInterval(timer);
  }
  timer = setInterval(() => void refresh(), cfg().interval * 1000);
}

// ---------- activation ----------

export function activate(context: vscode.ExtensionContext): void {
  ctx = context;
  createItems();

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeStatus.refresh', () => refresh(true)),
    vscode.commands.registerCommand('claudeStatus.showUsage', () => showDetailsPanel(panelState(), () => void refresh(true))),
    vscode.commands.registerCommand('claudeStatus.showDetails', () => {
      const u = lastUsage;
      const lines = [
        `Source: ${u ? (u.source === 'api' ? 'Live usage endpoint' : 'Local transcripts') : 'none'}`,
        u ? `Captured: ${fmtDateTime(u.capturedAt)}` : '',
        u?.plan ? `Plan: ${titleCase(u.plan)}` : '',
        ...(u?.windows.map((w) =>
          w.percent !== undefined
            ? `${w.label}: ${fmtPercent(w.percent)}${w.resetsAt ? `, resets ${fmtDateTime(w.resetsAt)}` : ''}`
            : `${w.label}: ${fmtTokens(w.tokens ?? 0)} tokens`) ?? []),
        u?.extra ? `Extra usage: ${u.extra.enabled ? 'enabled' : 'disabled'}` : '',
        u?.detail ?? '',
        u?.fallbackReason ?? usageError ?? '',
        lastService ? `Service: ${lastService.description}` : serviceError ?? '',
        `Claude folder: ${cfg().claudeHome}`,
      ].filter(Boolean);
      vscode.window.showInformationMessage('Claude Pastel Status', { modal: true, detail: lines.join('\n') });
    }),
    vscode.commands.registerCommand('claudeStatus.openStatusPage', () =>
      vscode.env.openExternal(vscode.Uri.parse(cfg().statusUrl))),
    vscode.commands.registerCommand('claudeStatus.openClaudeFolder', () =>
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(cfg().claudeHome))),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('workbench.colorCustomizations') || e.affectsConfiguration('workbench.colorTheme')) {
        render();
      }
      if (!e.affectsConfiguration('claudeStatus')) {
        return;
      }
      if (e.affectsConfiguration('claudeStatus.statusBarAlignment')) {
        createItems();
      }
      schedule();
      void refresh();
    }),
    { dispose: () => { if (timer) { clearInterval(timer); } if (tickTimer) { clearInterval(tickTimer); } } },
  );

  context.subscriptions.push(vscode.window.onDidChangeActiveColorTheme(() => render()));

  // Re-render every minute so countdowns stay fresh between network refreshes.
  tickTimer = setInterval(() => { renderUsage(); }, 60 * 1000);

  schedule();
  void refresh();
}

export function deactivate(): void {
  if (timer) {
    clearInterval(timer);
  }
  if (tickTimer) {
    clearInterval(tickTimer);
  }
}
