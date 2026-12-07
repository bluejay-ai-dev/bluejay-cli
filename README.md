# bluejay

Every Bluejay MCP tool as a command, plus one-command onboarding for your AI coding tools.

```
npm i -g bluejay-onboard
bluejay login                         # or export BLUEJAY_API_KEY=bj_xxx
bluejay tools                         # every command (one per MCP tool, always in sync)
bluejay tools simulation              # filter
bluejay get-agent --help              # options, types, required args
bluejay get-agent 123                 # required args can be positional
bluejay update-simulation 42 --max-call-duration 5
bluejay create-digital-humans --json "$(cat dhs.json)"
bluejay list-agents | jq '.agents[].name'
```

Commands come from the server's `tools/list`, so a new MCP tool is a new CLI command with no release.
Flags are coerced from the tool's schema (numbers, booleans, comma lists or repeated flags for arrays, JSON for objects).
Output is JSON on stdout; tool errors go to stderr with exit code 1.

Env: `BLUEJAY_API_KEY`, `BLUEJAY_ORG_ID` (workspace), `BLUEJAY_MCP_URL` (point at local or a preview).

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
