# bluejay

Bluejay from the terminal. Every Bluejay MCP tool is a command, grouped as `bluejay <resource> <action>`.

```
npm i -g bluejay-onboard
bluejay login                          # browser login; CI: echo $KEY | bluejay login --with-token, or BLUEJAY_API_KEY
bluejay agent list                     # table on a terminal, JSON when piped
bluejay simulation get 40294 --json
bluejay agent list --jq '.agents[].name'
bluejay digital-human create --input @dhs.json
bluejay run 40294 --watch --min-success-rate 80   # CI gate: exits 1 below the threshold
bluejay watch 739510                   # follow an existing run
bluejay api GET /v1/all-agents         # raw REST
bluejay completion zsh > "${fpath[1]}/_bluejay"
```

- Commands come from the server's `tools/list`, so a new MCP tool is a new command with no release. `bluejay tools` lists them flat; the flat names (`list-agents`) also work.
- Flags are typed from each tool's schema: numbers, booleans, comma lists or repeated flags for arrays, JSON for objects. Required args can be positional. `--input` takes JSON, `@file` or `-` for stdin.
- Commands that spend credits or can't be undone (queue, start, send, delete, release, end, merge, push) ask first, and need `--yes` when there is no terminal.
- Errors go to stderr with exit code 1.

Env: `BLUEJAY_API_KEY`, `BLUEJAY_ORG_ID`, `BLUEJAY_MCP_URL` (point at local or a preview).

## Onboarding

One command to wire Bluejay into your AI coding tools and run your first simulation.

```
npx bluejay-onboard bj_xxx
```

The key can come from (in precedence order) `BLUEJAY_API_KEY`, `--api-key bj_xxx`, a positional arg, or an interactive prompt.

Dry run — see the full flow (detection, bars, picker) without installing, wiring, or launching anything:

```
npx bluejay-onboard --dry-run        # also: --dry, -n, or BLUEJAY_DRY_RUN=1
```

## What it does

1. **Authenticate** — reads `BLUEJAY_API_KEY` (or prompts), verifies it, persists it to your shell rc.
2. **Python SDK** — installs `bluejay-sdk` (uv or pip). Using the SDK requires writing code; MCP + skills don't.
3. **Skills** — clones the Bluejay skills into `~/.bluejay/skills`.
4. **Wire agents** — auto-adds the Bluejay MCP server + skills to every AI coding tool it detects
   (Claude Code, Codex, Gemini CLI, Cursor, Windsurf, Antigravity, Claude Desktop).

Then it clears the screen and lets you pick one of your installed agents to run guided onboarding:
connect your agent → build a simulation with digital humans matching your use case → run it →
open the live run.

## Requirements

- Node ≥ 18
- A Bluejay account + API key — https://app.getbluejay.ai/settings/api-keys

## Develop

```
npm install
npm run dev      # run from source (node --experimental-strip-types)
npm run build    # bundle to dist/cli.js and dist/bluejay.js
npm test
node dist/bluejay.js tools
```
