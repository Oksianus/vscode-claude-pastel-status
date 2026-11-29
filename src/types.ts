export interface UsageWindow {
  key: string;
  label: string;
  /** 0–100, undefined when only token counts are known (local mode) */
  percent?: number;
  resetsAt?: Date;
  /** local mode only: input + output + cache-write tokens */
  tokens?: number;
  /** local mode only: cache-read tokens, reported separately because they dwarf everything else */
  cacheReadTokens?: number;
  messages?: number;
}

export interface ExtraUsage {
  enabled: boolean;
  monthlyLimit?: number;
  usedCredits?: number;
  percent?: number;
}

export interface UsageSnapshot {
  source: 'api' | 'local';
  capturedAt: Date;
  windows: UsageWindow[];
  plan?: string;
  extra?: ExtraUsage;
  /** reason the live API wasn't used, when we fell back */
  fallbackReason?: string;
  /** extra detail, e.g. which credential file was used */
  detail?: string;
}

export type ServiceIndicator = 'none' | 'minor' | 'major' | 'critical' | 'maintenance' | 'unknown';

export interface ServiceComponent {
  name: string;
  status: string;
}

export interface ServiceIncident {
  id: string;
  name: string;
  status: string;
  impact: string;
  url?: string;
  updatedAt?: Date;
  latestUpdate?: string;
}

export interface ServiceStatus {
  indicator: ServiceIndicator;
  description: string;
  components: ServiceComponent[];
  incidents: ServiceIncident[];
  capturedAt: Date;
}
