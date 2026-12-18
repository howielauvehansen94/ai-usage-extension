# AI Usage

A GNOME Shell 46 extension that shows how much of your Codex, Claude Code and
Antigravity usage allowances you have consumed. A combined top-bar indicator
shows one percentage per provider; open it for reset countdowns, per-window
meters and failures isolated per provider.

## Screenshots

| Dark | Light |
| --- | --- |
| ![Popup and top-bar provider icons in dark theme](screenshots/popup-dark.png) | ![Popup and top-bar provider icons in light theme](screenshots/popup-light.png) |

## Features

- Percentages mean usage consumed. Color thresholds: teal below 80%, warning
  from 80%, critical from 95%.
- Automatic refresh on the configured interval (default 5 minutes) and a manual
  refresh button.
- In-memory cache retained as stale when a refresh fails, and cleared when a
  provider is signed out.
- HTTP 429 responses back off from 5 to 30 minutes, honoring `Retry-After`.
- Opening the popup only re-renders cached data; it does not fetch.
- Bifrost Teal Section cards for dark and light color schemes.

## Data sources

Credentials are read read-only; the extension never writes credentials, logs
tokens or logs raw API responses.

- **Codex**: `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`), then
  `GET https://chatgpt.com/backend-api/wham/usage`.
- **Claude Code**: `$CLAUDE_CONFIG_DIR/.credentials.json` (default
  `~/.claude/.credentials.json`), then
  `GET https://api.anthropic.com/api/oauth/usage`. An expired access token is
  not refreshed; run Claude Code to renew the session.
- **Antigravity**: runs `agy -p /usage --output-format json` without a shell,
  located on `PATH` or at `~/.local/bin/agy`.

## Install

```sh
mkdir -p dist
gnome-extensions pack --force --extra-source=lib --extra-source=assets \
  --schema=schemas/org.gnome.shell.extensions.ai-usage.gschema.xml \
  --out-dir=dist .
gnome-extensions install --force dist/ai-usage@havard.shell-extension.zip
gnome-extensions enable ai-usage@havard
```

On a Wayland session, log out and back in if GNOME Shell has not noticed the
new extension yet.

## Test

Model, transport and controller checks:

```sh
gjs -m tests/run.js
```
