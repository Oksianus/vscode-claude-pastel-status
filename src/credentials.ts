import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';

export interface ClaudeCredentials {
  accessToken: string;
  expiresAt?: number; // epoch ms
  subscriptionType?: string;
  rateLimitTier?: string;
  source: string; // where the token was read from
}

/** Resolve the Claude Code config dir: setting > $CLAUDE_CONFIG_DIR > ~/.claude */
export function resolveClaudeHome(setting: string | undefined): string {
  let dir = (setting || '').trim() || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  if (dir.startsWith('~')) {
    dir = path.join(os.homedir(), dir.slice(1));
  }
  return dir;
}

function parseCredentialJson(raw: string, source: string): ClaudeCredentials | undefined {
  try {
    const json = JSON.parse(raw);
    const oauth = json?.claudeAiOauth ?? json;
    const token = oauth?.accessToken;
    if (typeof token !== 'string' || !token) {
      return undefined;
    }
    return {
      accessToken: token,
      expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : undefined,
      subscriptionType: typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType : undefined,
      rateLimitTier: typeof oauth.rateLimitTier === 'string' ? oauth.rateLimitTier : undefined,
      source,
    };
  } catch {
    return undefined;
  }
}

/** macOS stores Claude Code credentials in the login keychain. Read-only lookup. */
function readMacKeychain(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 5000 },
      (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined),
    );
  });
}

/**
 * Read the OAuth token that `claude` (Claude Code) saved on login. Read-only.
 * Refreshing is a separate, opt-in step: see refreshCredentialsFile().
 */
export async function readCredentials(claudeHome: string): Promise<ClaudeCredentials | undefined> {
  const file = path.join(claudeHome, '.credentials.json');
  try {
    const raw = await fs.readFile(file, 'utf8');
    const creds = parseCredentialJson(raw, file);
    if (creds) {
      return creds;
    }
  } catch {
    // fall through
  }
  if (process.platform === 'darwin') {
    const raw = await readMacKeychain();
    if (raw) {
      return parseCredentialJson(raw, 'macOS Keychain');
    }
  }
  return undefined;
}

// Same values Claude Code itself uses (production config in the Claude Code binary).
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

export class RefreshError extends Error {}

/**
 * Opt-in only (claudeStatus.refreshExpiredToken). Exchanges the stored refresh token for a new
 * access token exactly like Claude Code does, and writes the result back into
 * <claudeHome>/.credentials.json, keeping every other field untouched.
 *
 * Only the credentials file is ever written; a macOS Keychain login is never modified.
 * The refresh token rotates on every refresh, so if Claude Code refreshed first we simply
 * pick up its newer token from the file instead.
 */
export async function refreshCredentialsFile(claudeHome: string, timeoutMs = 15000): Promise<ClaudeCredentials> {
  const file = path.join(claudeHome, '.credentials.json');
  const readFile = async () => JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, any>;

  let json: Record<string, any>;
  try {
    json = await readFile();
  } catch {
    throw new RefreshError(`Can't read ${file}; log in with \`claude\` first.`);
  }
  const oauth = json.claudeAiOauth;
  if (!oauth || typeof oauth.refreshToken !== 'string' || !oauth.refreshToken) {
    throw new RefreshError('No refresh token saved by Claude Code. Run `claude` and /login.');
  }
  // Someone (Claude Code, another VS Code window) may have refreshed already.
  if (typeof oauth.expiresAt === 'number' && oauth.expiresAt > Date.now() + 60_000) {
    return parseCredentialJson(JSON.stringify(json), file)!;
  }
  if (typeof oauth.refreshTokenExpiresAt === 'number' && oauth.refreshTokenExpiresAt < Date.now()) {
    throw new RefreshError('Claude Code login has fully expired. Run `claude` and /login.');
  }

  const body: Record<string, string> = { grant_type: 'refresh_token', refresh_token: oauth.refreshToken, client_id: CLIENT_ID };
  if (Array.isArray(oauth.scopes) && oauth.scopes.length) {
    body.scope = oauth.scopes.join(' ');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    throw new RefreshError(`Token refresh failed: ${(e as Error).name === 'AbortError' ? 'request timed out' : (e as Error).message}.`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    // invalid_grant usually means the refresh token was already rotated by Claude Code: re-read the file.
    const latest = await readFile().catch(() => undefined);
    const lo = latest?.claudeAiOauth;
    if (lo && lo.refreshToken !== oauth.refreshToken && typeof lo.expiresAt === 'number' && lo.expiresAt > Date.now()) {
      return parseCredentialJson(JSON.stringify(latest), file)!;
    }
    throw new RefreshError(
      res.status === 400 || res.status === 401
        ? 'Claude Code refused the saved refresh token. Run `claude` and /login.'
        : `Token refresh failed (HTTP ${res.status}).`,
    );
  }

  const t = (await res.json()) as Record<string, unknown>;
  if (typeof t.access_token !== 'string' || typeof t.expires_in !== 'number') {
    throw new RefreshError('Token refresh returned an unexpected response.');
  }
  const now = Date.now();
  // Re-read right before writing so fields Claude Code changed meanwhile are kept.
  const fresh = await readFile().catch(() => json);
  fresh.claudeAiOauth = {
    ...(fresh.claudeAiOauth ?? oauth),
    accessToken: t.access_token,
    refreshToken: typeof t.refresh_token === 'string' && t.refresh_token ? t.refresh_token : oauth.refreshToken,
    expiresAt: now + t.expires_in * 1000,
    ...(typeof t.refresh_token_expires_in === 'number' ? { refreshTokenExpiresAt: now + t.refresh_token_expires_in * 1000 } : {}),
    ...(typeof t.scope === 'string' && t.scope ? { scopes: t.scope.split(' ').filter(Boolean) } : {}),
  };
  // Atomic replace: write a temp file next to it, then rename over the original.
  const tmp = `${file}.${process.pid}.${now}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(fresh), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
  return parseCredentialJson(JSON.stringify(fresh), file)!;
}
