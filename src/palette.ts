import * as vscode from 'vscode';

/**
 * Hover tooltips (MarkdownString) can't use theme color variables, only inline hex colors on <span>.
 * This mirrors the contributed claudeStatus.* colors per theme kind and honours
 * workbench.colorCustomizations overrides.
 */
export type Tone = 'ok' | 'info' | 'warning' | 'error' | 'accent' | 'muted' | 'track';

const DARK: Record<Tone, string> = {
  ok: '#A8E6C1',
  info: '#A9D4F5',
  warning: '#FFD3A8',
  error: '#F5AEBB',
  accent: '#C9B8EC',
  muted: '#A19F9D',
  track: '#4A4846',
};

const LIGHT: Record<Tone, string> = {
  ok: '#0E7A4A',
  info: '#1F6FB8',
  warning: '#A65A10',
  error: '#B4233C',
  accent: '#6B4FBB',
  muted: '#8A8886',
  track: '#D2D0CE',
};

// Bar fills: pastel on dark, slightly deeper pastel on light so thin glyphs stay visible.
const DARK_FILL: Partial<Record<Tone, string>> = {};
const LIGHT_FILL: Partial<Record<Tone, string>> = {
  ok: '#5FBF8A',
  warning: '#F0A35E',
  error: '#E57C90',
  accent: '#9F86DB',
  info: '#6FAEE0',
};

function isLight(): boolean {
  const k = vscode.window.activeColorTheme.kind;
  return k === vscode.ColorThemeKind.Light || k === vscode.ColorThemeKind.HighContrastLight;
}

function overrides(): Record<string, string> {
  const all = vscode.workspace.getConfiguration('workbench').get<Record<string, unknown>>('colorCustomizations') ?? {};
  const out: Record<string, string> = {};
  const take = (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith('claudeStatus.') && typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) {
        out[k] = v;
      }
    }
  };
  take(all);
  // Theme-scoped overrides: "[Theme Name]": { ... }
  const themeName = vscode.workspace.getConfiguration('workbench').get<string>('colorTheme');
  const scoped = themeName ? all[`[${themeName}]`] : undefined;
  if (scoped && typeof scoped === 'object') {
    take(scoped as Record<string, unknown>);
  }
  return out;
}

export function textColor(tone: Tone): string {
  return overrides()[`claudeStatus.${tone}`] ?? (isLight() ? LIGHT : DARK)[tone];
}

export function fillColor(tone: Tone): string {
  const o = overrides();
  return o[`claudeStatus.${tone}Fill`] ?? o[`claudeStatus.${tone}`]
    ?? (isLight() ? LIGHT_FILL : DARK_FILL)[tone] ?? (isLight() ? LIGHT : DARK)[tone];
}

/** Colored inline text for hovers. Text must already be markdown-safe. */
export function span(text: string, hex: string, bold = false): string {
  const inner = bold ? `<b>${text}</b>` : text;
  return `<span style="color:${hex};">${inner}</span>`;
}

/** Colored ▰▰▰▱▱▱ bar for hovers. */
export function colorBar(percent: number, tone: Tone, width = 14): string {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  const on = filled ? span('▰'.repeat(filled), fillColor(tone)) : '';
  const off = width - filled ? span('▱'.repeat(width - filled), textColor('track')) : '';
  return on + off;
}
