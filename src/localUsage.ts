import * as fs from 'fs/promises';
import * as path from 'path';
import { UsageSnapshot, UsageWindow } from './types';

/**
 * Offline mode: Claude Code writes JSONL transcripts to <claudeHome>/projects/<project>/<session>.jsonl.
 * Each assistant entry carries message.usage token counts. We can't know plan percentages offline,
 * so we report tokens for the active 5-hour block and the last 7 days.
 */

interface Entry {
  ts: number;
  tokens: number;
  cacheRead: number;
  id: string;
}

interface CacheItem {
  mtimeMs: number;
  size: number;
  entries: Entry[];
}

const BLOCK_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const cache = new Map<string, CacheItem>();

async function listJsonl(dir: string, sinceMs: number, out: string[], depth = 0): Promise<void> {
  if (depth > 4) {
    return;
  }
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) {
      await listJsonl(p, sinceMs, out, depth + 1);
    } else if (d.isFile() && d.name.endsWith('.jsonl')) {
      try {
        const st = await fs.stat(p);
        if (st.mtimeMs >= sinceMs) {
          out.push(p);
        }
      } catch {
        // ignore
      }
    }
  }
}

function parseFile(text: string): Entry[] {
  const entries: Entry[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) {
      continue;
    }
    try {
      const j = JSON.parse(line);
      const u = j?.message?.usage;
      if (!u || j.type !== 'assistant') {
        continue;
      }
      const ts = Date.parse(j.timestamp);
      if (isNaN(ts)) {
        continue;
      }
      const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      const tokens = n(u.input_tokens) + n(u.output_tokens) + n(u.cache_creation_input_tokens);
      // Claude Code writes one line per content block (thinking, text, tool_use) of the same API response,
      // each repeating the same usage. Dedupe on message id + request id; fall back to the line's uuid.
      const id = j.message?.id || j.requestId ? `${j.message?.id ?? ''}:${j.requestId ?? ''}` : `uuid:${j.uuid ?? ts}`;
      entries.push({ ts, tokens, cacheRead: n(u.cache_read_input_tokens), id });
    } catch {
      // partial/corrupt line
    }
  }
  return entries;
}

async function loadEntries(file: string): Promise<Entry[]> {
  const st = await fs.stat(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.entries;
  }
  const entries = parseFile(await fs.readFile(file, 'utf8'));
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

export async function readLocalUsage(claudeHome: string): Promise<UsageSnapshot> {
  const now = Date.now();
  const since = now - WEEK_MS;
  const files: string[] = [];
  await listJsonl(path.join(claudeHome, 'projects'), since, files);

  const seen = new Set<string>();
  const all: Entry[] = [];
  for (const f of files) {
    try {
      for (const e of await loadEntries(f)) {
        if (e.ts >= since && !seen.has(e.id)) {
          seen.add(e.id);
          all.push(e);
        }
      }
    } catch {
      // unreadable file
    }
  }
  all.sort((a, b) => a.ts - b.ts);

  // Find the active 5h block: starts at the first message after a gap of >= 5h, floored to the hour.
  let blockStart: number | undefined;
  for (const e of all) {
    if (blockStart === undefined || e.ts >= blockStart + BLOCK_MS) {
      const d = new Date(e.ts);
      d.setMinutes(0, 0, 0);
      blockStart = d.getTime();
    }
  }
  const windows: UsageWindow[] = [];
  if (blockStart !== undefined && now < blockStart + BLOCK_MS) {
    const inBlock = all.filter((e) => e.ts >= blockStart!);
    windows.push({
      key: 'five_hour',
      label: '5h',
      tokens: inBlock.reduce((s, e) => s + e.tokens, 0),
      cacheReadTokens: inBlock.reduce((s, e) => s + e.cacheRead, 0),
      messages: inBlock.length,
      resetsAt: new Date(blockStart + BLOCK_MS),
    });
  } else {
    windows.push({ key: 'five_hour', label: '5h', tokens: 0, cacheReadTokens: 0, messages: 0 });
  }
  const week = all.filter((e) => e.ts >= now - WEEK_MS);
  windows.push({
    key: 'seven_day',
    label: '7d',
    tokens: week.reduce((s, e) => s + e.tokens, 0),
    cacheReadTokens: week.reduce((s, e) => s + e.cacheRead, 0),
    messages: week.length,
  });

  // Drop cache entries for files no longer in range.
  const live = new Set(files);
  for (const k of cache.keys()) {
    if (!live.has(k)) {
      cache.delete(k);
    }
  }

  return {
    source: 'local',
    capturedAt: new Date(),
    windows,
    detail: `${files.length} transcript file(s) scanned in ${path.join(claudeHome, 'projects')}`,
  };
}
