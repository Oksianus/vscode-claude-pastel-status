import { ServiceIndicator, ServiceStatus } from './types';

/** Reads the public Atlassian Statuspage summary for Anthropic (status.claude.com). */
export async function fetchServiceStatus(baseUrl: string, timeoutMs = 10000): Promise<ServiceStatus> {
  const url = baseUrl.replace(/\/+$/, '') + '/api/v2/summary.json';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Status page returned HTTP ${res.status}`);
    }
    const j = (await res.json()) as any;
    const ind = String(j?.status?.indicator ?? 'unknown') as ServiceIndicator;
    const components = Array.isArray(j?.components)
      ? j.components
          .filter((c: any) => c && !c.group && typeof c.name === 'string')
          .map((c: any) => ({ name: c.name, status: String(c.status ?? 'unknown') }))
      : [];
    const incidents = Array.isArray(j?.incidents)
      ? j.incidents.map((i: any) => ({
          id: String(i.id),
          name: String(i.name ?? 'Incident'),
          status: String(i.status ?? ''),
          impact: String(i.impact ?? ''),
          url: typeof i.shortlink === 'string' ? i.shortlink : undefined,
          updatedAt: i.updated_at ? new Date(i.updated_at) : undefined,
          latestUpdate: Array.isArray(i.incident_updates) && i.incident_updates[0]?.body
            ? String(i.incident_updates[0].body)
            : undefined,
        }))
      : [];
    const maintenance = Array.isArray(j?.scheduled_maintenances)
      && j.scheduled_maintenances.some((m: any) => m?.status === 'in_progress');
    return {
      indicator: ['none', 'minor', 'major', 'critical'].includes(ind)
        ? (ind === 'none' && maintenance ? 'maintenance' : ind)
        : 'unknown',
      description: String(j?.status?.description ?? 'Unknown'),
      components,
      incidents,
      capturedAt: new Date(),
    };
  } finally {
    clearTimeout(timer);
  }
}
