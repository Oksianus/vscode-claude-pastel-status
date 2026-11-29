export function fmtDuration(ms: number): string {
  if (ms <= 0) {
    return 'now';
  }
  const m = Math.round(ms / 60000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const min = m % 60;
  if (d > 0) {
    return `${d}d${h ? ` ${h}h` : ''}`;
  }
  if (h > 0) {
    return `${h}h${min ? ` ${min}m` : ''}`;
  }
  return `${min}m`;
}

export function fmtUntil(date: Date | undefined, now = Date.now()): string | undefined {
  return date ? fmtDuration(date.getTime() - now) : undefined;
}

export function fmtPercent(p: number): string {
  return p >= 10 || p === 0 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`;
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) {
    return `${(n / 1e9).toFixed(2)}B`;
  }
  if (n >= 1e6) {
    return `${(n / 1e6).toFixed(1)}M`;
  }
  if (n >= 1e3) {
    return `${(n / 1e3).toFixed(1)}k`;
  }
  return String(n);
}

/** Text progress bar for tooltips, e.g. ▰▰▰▱▱▱▱▱▱▱ */
export function textBar(percent: number, width = 12): string {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

export function fmtDateTime(d: Date): string {
  return d.toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function titleCase(s: string): string {
  return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Compact reset time for hovers: "2:09 AM" if within a day, else "Thu 7:35 PM". */
export function fmtShortDateTime(d: Date, now = Date.now()): string {
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return d.getTime() - now < 24 * 60 * 60 * 1000 ? time : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
}
