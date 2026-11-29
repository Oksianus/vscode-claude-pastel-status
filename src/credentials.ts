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
 * Read the OAuth token that `claude` (Claude Code) saved on login.
 * Never writes anything and never refreshes the token — running Claude Code refreshes it.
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
