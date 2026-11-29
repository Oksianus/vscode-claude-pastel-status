import * as vscode from 'vscode';
import { readCredentials, resolveClaudeHome } from './credentials';
import { fetchUsage } from './usageApi';
import { readLocalUsage } from './localUsage';
import { fetchServiceStatus } from './serviceStatus';
import { ServiceStatus, UsageSnapshot, UsageWindow } from './types';
import { escapeHtml, fmtDateTime, fmtShortDateTime, fmtPercent, fmtTokens, fmtUntil, titleCase } from './format';
import { Tone, colorBar, fillColor, span, textColor } from './palette';
import { PanelState, showDetailsPanel, updateDetailsPanel } from './detailsPanel';

const SEEN_INCIDENTS_KEY = 'claudeStatus.seenIncidents';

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
    interval: Math.max(30, c.get<number>('refreshIntervalSeconds', 120)),
    lookbackDays: c.get<number>('lookbackDays', 7),
    warn: c.get<number>('warningThreshold', 80),
    error: c.get<number>('errorThreshold', 95),
    serviceMode: c.get<'always' | 'issuesOnly' | 'off'>('serviceStatus', 'always'),
    statusUrl: c.get<string>('serviceStatusUrl', 'https://status.claude.com'),
    notify: c.get<boolean>('notifyOnIncident', true),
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

async function loadUsage(): Promise<void> {
  const c = cfg();
  if (c.source === 'local') {
    lastUsage = await readLocalUsage(c.claudeHome, c.lookbackDays);
    usageError = undefined;
    return;
  }
  const creds = await readCredentials(c.claudeHome);
  let reason: string;
  if (creds) {
    try {
      lastUsage = await fetchUsage(creds);
      usageError = undefined;
      return;
    } catch (e) {
      reason = (e as Error).message;
    }
  } else {
    reason = `Not logged in — no Claude Code credentials found in ${c.claudeHome}. Run \`claude\` and /login.`;
  }
  // Fallback: keep the last good live snapshot if it's recent, else read local transcripts.
  if (lastUsage?.source === 'api' && Date.now() - lastUsage.capturedAt.getTime() < 15 * 60 * 1000) {
    usageError = `Live refresh failed (${reason}). Showing snapshot from ${fmtDateTime(lastUsage.capturedAt)}.`;
    return;
  }
  try {
    const local = await readLocalUsage(c.claudeHome, c.lookbackDays);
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

async function refresh(): Promise<void> {
  if (refreshing) {
    return;
  }
  refreshing = true;
  if (!lastUsage) {
    usageItem.text = '$(sync~spin) Claude';
    usageItem.show();
  }
  try {
    await Promise.all([loadUsage(), loadService()]);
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
      md.appendMarkdown(`| **${escapeHtml(w.label)}** | ${span(`${w.messages ?? 0} msgs`, muted)} | ${span(fmtTokens(w.tokens ?? 0) + ' tok', textColor('info'), true)} | ${reset} |\n`);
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
    vscode.commands.registerCommand('claudeStatus.refresh', () => refresh()),
    vscode.commands.registerCommand('claudeStatus.showUsage', () => showDetailsPanel(panelState(), () => void refresh())),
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
      vscode.window.showInformationMessage('Claude Status', { modal: true, detail: lines.join('\n') });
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
