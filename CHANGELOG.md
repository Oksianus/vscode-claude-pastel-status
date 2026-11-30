# Changelog

## 0.1.4

- New opt-in setting `claudeStatus.refreshExpiredToken` (off by default): renews an expired Claude Code login token the same way Claude Code does and saves it back to `~/.claude/.credentials.json`. Useful when you mostly use the Claude desktop app, which keeps its own login and never updates that file. Also retries once after an HTTP 401.
- Clearer message when the saved token has expired: says when, why the desktop app does not help, and how to fix it.

## 0.1.3

- Gentler on the usage endpoint: all VS Code windows share one fetch per refresh interval, and an HTTP 429 now starts a backoff (honouring Retry-After, otherwise doubling up to 30 minutes) instead of retrying on the next tick.
- While rate-limited, the last live percentages stay on screen for up to an hour before falling back to local token counts.
- Clearer, properly punctuated error messages.
- Panel, dialog and command titles say "Claude Pastel Status".
- Local mode: fixed double counting (Claude Code repeats the same usage on every content block of a response), and cache reads are now shown separately instead of being added to the token total.
- Local 7d row reads "last 7 days" instead of "no active window".
- `source: api` is now truly live-only: it keeps the last live snapshot on failure and never switches to local token counts.
- Default refresh interval raised to 5 minutes (minimum 60 seconds).
- Removed the `lookbackDays` setting, which had no visible effect.
- Webview nonce now uses crypto.randomBytes.

## 0.1.2

- New extension icon: a pastel usage gauge with a sparkle on a deep indigo tile.
- Repository links point to vscode-claude-pastel-status.

## 0.1.1

- Hover tooltips now use the pastel palette (colored bars, percents and reset times), following the active theme and any `claudeStatus.*` color overrides.
- Shorter reset times in the hover.

## 0.1.0

- Initial release: Claude Code 5-hour and weekly usage limits in the status bar (live endpoint or local transcripts).
- Anthropic service status from status.claude.com, with incident notifications.
- Fluent-style pastel theme colors, compact mode, details panel.
