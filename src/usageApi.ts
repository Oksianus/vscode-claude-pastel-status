import { ClaudeCredentials } from './credentials';
import { ExtraUsage, UsageSnapshot, UsageWindow } from './types';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

const KNOWN_LABELS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly Opus',
  seven_day_sonnet: 'Weekly Sonnet',
  seven_day_oauth_apps: 'Weekly Apps',
  seven_day_cowork: 'Weekly Cowork',
};

const ORDER = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];

export class UsageApiError extends Error {
  constructor(message: string, public readonly status?: number, public readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Retry-After is either delta-seconds or an HTTP date. */
function parseRetryAfter(v: string | null): number | undefined {
  if (!v) {
    return undefined;
  }
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) {
    return secs * 1000;
  }
  const at = Date.parse(v);
  return isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function humanize(key: string): string {
  return key
    .replace(/^seven_day_?/, 'Weekly ')
    .replace(/^five_hour_?/, '5h ')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function toNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function toDate(v: unknown): Date | undefined {
  if (typeof v === 'string' || typeof v === 'number') {
    const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v);
    return isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}

/** Parse defensively: the endpoint is undocumented and may change shape. */
export function parseUsage(json: unknown): { windows: UsageWindow[]; extra?: ExtraUsage } {
  if (!json || typeof json !== 'object') {
    throw new UsageApiError('Unexpected usage response');
  }
  const obj = json as Record<string, unknown>;
  const windows: UsageWindow[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'extra_usage' || !value || typeof value !== 'object') {
      continue;
    }
    const v = value as Record<string, unknown>;
    const percent = toNumber(v.utilization);
    if (percent === undefined) {
      continue;
    }
    windows.push({
      key,
      label: KNOWN_LABELS[key] ?? humanize(key),
      percent: Math.max(0, percent),
      resetsAt: toDate(v.resets_at),
    });
  }
  windows.sort((a, b) => {
    const ia = ORDER.indexOf(a.key);
    const ib = ORDER.indexOf(b.key);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.key.localeCompare(b.key);
  });
  if (windows.length === 0) {
    throw new UsageApiError('Usage response contained no rate-limit windows');
  }

  let extra: ExtraUsage | undefined;
  const ex = obj.extra_usage as Record<string, unknown> | null | undefined;
  if (ex && typeof ex === 'object') {
    extra = {
      enabled: ex.is_enabled === true,
      monthlyLimit: toNumber(ex.monthly_limit),
      usedCredits: toNumber(ex.used_credits),
      percent: toNumber(ex.utilization),
    };
  }
  return { windows, extra };
}

export async function fetchUsage(creds: ClaudeCredentials, userAgent: string, timeoutMs = 10000): Promise<UsageSnapshot> {
  if (creds.expiresAt && creds.expiresAt < Date.now()) {
    const at = new Date(creds.expiresAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    throw new UsageApiError(
      `Claude Code's saved login token expired ${at}. The Claude desktop app keeps its own login and doesn't update it. ` +
      'Send a message in Claude Code (VS Code panel or `claude`), or turn on the "Refresh Expired Token" setting.',
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
        'User-Agent': userAgent,
      },
      signal: controller.signal,
    });
  } catch (e) {
    const msg = (e as Error).name === 'AbortError' ? 'Request timed out.' : `Network error: ${(e as Error).message}.`;
    throw new UsageApiError(msg);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) {
    throw new UsageApiError('Not authorized. Run `claude` and log in again.', res.status);
  }
  if (res.status === 429) {
    throw new UsageApiError('The usage endpoint is rate-limiting requests (HTTP 429).', res.status, parseRetryAfter(res.headers.get('retry-after')));
  }
  if (!res.ok) {
    throw new UsageApiError(`The usage endpoint returned HTTP ${res.status}.`, res.status);
  }
  const { windows, extra } = parseUsage(await res.json());
  return {
    source: 'api',
    capturedAt: new Date(),
    windows,
    extra,
    plan: creds.subscriptionType,
    detail: `Token from ${creds.source}`,
  };
}
