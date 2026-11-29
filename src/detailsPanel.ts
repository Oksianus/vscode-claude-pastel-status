import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { ServiceStatus, UsageSnapshot } from './types';
import { escapeHtml, fmtDateTime, fmtPercent, fmtTokens, fmtUntil, titleCase } from './format';

export interface PanelState {
  usage?: UsageSnapshot;
  usageError?: string;
  service?: ServiceStatus;
  serviceError?: string;
  warn: number;
  error: number;
  statusUrl: string;
}

let panel: vscode.WebviewPanel | undefined;

function tier(p: number, warn: number, err: number): string {
  return p >= err ? 'error' : p >= warn ? 'warning' : 'ok';
}

function serviceTier(ind: string): string {
  switch (ind) {
    case 'none':
      return 'ok';
    case 'minor':
    case 'maintenance':
      return 'warning';
    case 'major':
    case 'critical':
      return 'error';
    default:
      return 'muted';
  }
}

function componentTier(status: string): string {
  if (status === 'operational') {
    return 'ok';
  }
  if (status === 'degraded_performance' || status === 'under_maintenance') {
    return 'warning';
  }
  if (status.includes('outage')) {
    return 'error';
  }
  return 'muted';
}

function render(webview: vscode.Webview, s: PanelState): string {
  const nonce = randomBytes(16).toString('base64');
  const u = s.usage;
  const now = Date.now();

  let usageHtml = '';
  if (u) {
    for (const w of u.windows) {
      const reset = w.resetsAt
        ? `resets in ${fmtUntil(w.resetsAt, now)} · ${escapeHtml(fmtDateTime(w.resetsAt))}`
        : w.key === 'seven_day' && w.percent === undefined
          ? 'last 7 days'
          : 'no active window';
      if (w.percent !== undefined) {
        const t = tier(w.percent, s.warn, s.error);
        usageHtml += `
          <div class="row">
            <div class="row-head"><span class="label">${escapeHtml(w.label)}</span>
              <span class="value ${t}">${fmtPercent(w.percent)}</span></div>
            <div class="track"><div class="fill ${t}" style="width:${Math.min(100, w.percent)}%"></div></div>
            <div class="sub">${reset}</div>
          </div>`;
      } else {
        usageHtml += `
          <div class="row">
            <div class="row-head"><span class="label">${escapeHtml(w.label)}</span>
              <span class="value info">${fmtTokens(w.tokens ?? 0)} tokens</span></div>
            <div class="sub">${w.messages ?? 0} messages${w.cacheReadTokens ? ` · +${fmtTokens(w.cacheReadTokens)} cache reads` : ''} · ${reset}</div>
          </div>`;
      }
    }
    if (u.extra) {
      const ex = u.extra;
      const used = ex.usedCredits !== undefined && ex.monthlyLimit !== undefined
        ? `${ex.usedCredits} / ${ex.monthlyLimit} credits`
        : '';
      usageHtml += `
        <div class="row">
          <div class="row-head"><span class="label">Extra usage</span>
            <span class="value ${ex.enabled ? 'accent' : 'muted'}">${ex.enabled ? 'On' : 'Off'}</span></div>
          ${ex.enabled && ex.percent !== undefined
            ? `<div class="track"><div class="fill accent" style="width:${Math.min(100, ex.percent)}%"></div></div>`
            : ''}
          ${used ? `<div class="sub">${escapeHtml(used)}</div>` : ''}
        </div>`;
    }
  }

  const meta: string[] = [];
  if (u) {
    meta.push(`Source: <b>${u.source === 'api' ? 'Live usage endpoint' : 'Local transcripts'}</b>`);
    if (u.plan) {
      meta.push(`Plan: <b>${escapeHtml(titleCase(u.plan))}</b>`);
    }
    meta.push(`Captured ${escapeHtml(fmtDateTime(u.capturedAt))}`);
    if (u.detail) {
      meta.push(escapeHtml(u.detail));
    }
    if (u.source === 'local') {
      meta.push('Local mode can only count tokens (input + output + cache writes; cache reads shown separately). Plan percentages need the live endpoint.');
    }
  }

  const fallback = u?.fallbackReason || s.usageError;
  const sv = s.service;
  const st = sv ? serviceTier(sv.indicator) : 'muted';
  const comps = sv?.components
    .map((c) => `<li><span class="dot ${componentTier(c.status)}"></span>${escapeHtml(c.name)}
       <span class="sub right">${escapeHtml(titleCase(c.status))}</span></li>`)
    .join('') ?? '';
  const incidents = sv?.incidents
    .map((i) => `<div class="incident">
        <div><span class="pill ${i.impact === 'critical' || i.impact === 'major' ? 'error' : 'warning'}">${escapeHtml(titleCase(i.status))}</span>
        ${i.url ? `<a href="${escapeHtml(i.url)}">${escapeHtml(i.name)}</a>` : escapeHtml(i.name)}</div>
        ${i.latestUpdate ? `<div class="sub">${escapeHtml(i.latestUpdate)}</div>` : ''}
      </div>`)
    .join('') ?? '';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root {
    --ok: var(--vscode-claudeStatus-ok);
    --info: var(--vscode-claudeStatus-info);
    --warning: var(--vscode-claudeStatus-warning);
    --error: var(--vscode-claudeStatus-error);
    --accent: var(--vscode-claudeStatus-accent);
    --muted: var(--vscode-claudeStatus-muted);
    --ok-fill: var(--vscode-claudeStatus-okFill);
    --warning-fill: var(--vscode-claudeStatus-warningFill);
    --error-fill: var(--vscode-claudeStatus-errorFill);
    --accent-fill: var(--vscode-claudeStatus-accentFill);
  }
  body { font-family: "Segoe UI Variable", "Segoe UI", var(--vscode-font-family); color: var(--vscode-foreground);
         padding: 24px; max-width: 720px; margin: 0 auto; }
  header { display:flex; align-items:center; justify-content:space-between; margin-bottom: 20px; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; display:flex; align-items:center; gap:10px; }
  h1 .logo { width: 12px; height: 12px; border-radius: 4px; background: var(--accent-fill); }
  h2 { font-size: 13px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; opacity: .75; margin: 0 0 12px; }
  .card { background: color-mix(in srgb, var(--vscode-editor-background) 85%, var(--vscode-foreground) 4%);
          border: 1px solid color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
          border-radius: 10px; padding: 18px 20px; margin-bottom: 16px; box-shadow: 0 1.6px 3.6px rgba(0,0,0,.08), 0 .3px .9px rgba(0,0,0,.06); }
  .row { margin-bottom: 16px; } .row:last-child { margin-bottom: 0; }
  .row-head { display:flex; justify-content:space-between; align-items:baseline; margin-bottom: 6px; }
  .label { font-weight: 600; } .value { font-weight: 600; font-variant-numeric: tabular-nums; }
  .track { height: 8px; border-radius: 999px; overflow: hidden;
           background: color-mix(in srgb, var(--vscode-foreground) 10%, transparent); }
  .fill { height: 100%; border-radius: 999px; transition: width .4s ease; }
  .fill.ok { background: var(--ok-fill); } .fill.warning { background: var(--warning-fill); }
  .fill.error { background: var(--error-fill); } .fill.accent { background: var(--accent-fill); }
  .value.ok, .ok-text { color: var(--ok); } .value.warning { color: var(--warning); } .value.error { color: var(--error); }
  .value.info { color: var(--info); } .value.accent { color: var(--accent); } .value.muted { color: var(--muted); }
  .sub { font-size: 12px; opacity: .7; margin-top: 4px; } .right { margin-left:auto; margin-top:0; }
  .meta { font-size: 12px; opacity: .75; line-height: 1.7; }
  .note { border-left: 3px solid var(--warning); padding: 8px 12px; border-radius: 6px; margin-bottom: 16px; font-size: 12.5px;
          background: color-mix(in srgb, var(--warning) 14%, transparent); }
  ul { list-style: none; padding: 0; margin: 0; } li { display:flex; align-items:center; gap:10px; padding: 5px 0; }
  .dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
  .dot.ok { background: var(--ok-fill); } .dot.warning { background: var(--warning-fill); } .dot.error { background: var(--error-fill); } .dot.muted { background: var(--muted); }
  .banner { display:flex; align-items:center; gap:10px; font-weight:600; margin-bottom: 12px; }
  .pill { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; margin-right: 6px; color: #201F1E; }
  .pill.warning { background: var(--warning-fill); } .pill.error { background: var(--error-fill); }
  .incident { padding: 8px 0; border-top: 1px solid color-mix(in srgb, var(--vscode-foreground) 8%, transparent); }
  a { color: var(--vscode-textLink-foreground); }
  button { font: inherit; border: 1px solid color-mix(in srgb, var(--accent) 60%, transparent); color: var(--vscode-foreground);
           background: color-mix(in srgb, var(--accent) 18%, transparent); border-radius: 6px; padding: 5px 14px; cursor: pointer; }
  button:hover { background: color-mix(in srgb, var(--accent) 30%, transparent); }
</style></head>
<body>
  <header><h1><span class="logo"></span>Claude Pastel Status</h1><button id="refresh">Refresh</button></header>
  ${fallback ? `<div class="note">${escapeHtml(fallback)}</div>` : ''}
  <section class="card"><h2>Usage limits</h2>
    ${usageHtml || '<div class="sub">No usage data yet.</div>'}
  </section>
  ${meta.length ? `<section class="card meta">${meta.join('<br>')}</section>` : ''}
  <section class="card"><h2>Service status</h2>
    ${sv
      ? `<div class="banner"><span class="dot ${st}"></span>${escapeHtml(sv.description)}</div>
         ${incidents}
         <ul>${comps}</ul>
         <div class="sub" style="margin-top:10px">Checked ${escapeHtml(fmtDateTime(sv.capturedAt))} ·
           <a href="${escapeHtml(s.statusUrl)}">${escapeHtml(s.statusUrl.replace(/^https?:\/\//, ''))}</a></div>`
      : `<div class="sub">${escapeHtml(s.serviceError ?? 'Service status is turned off.')}</div>`}
  </section>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  </script>
</body></html>`;
}

export function showDetailsPanel(state: PanelState, onRefresh: () => void): void {
  if (panel) {
    panel.reveal(vscode.ViewColumn.Active);
  } else {
    panel = vscode.window.createWebviewPanel('claudeStatus.details', 'Claude Pastel Status', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
    });
    panel.onDidDispose(() => (panel = undefined));
    panel.webview.onDidReceiveMessage((m) => {
      if (m?.type === 'refresh') {
        onRefresh();
      }
    });
  }
  panel.webview.html = render(panel.webview, state);
}

export function updateDetailsPanel(state: PanelState): void {
  if (panel) {
    panel.webview.html = render(panel.webview, state);
  }
}
