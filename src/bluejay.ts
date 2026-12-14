#!/usr/bin/env node
// `bluejay`: every Bluejay MCP tool as a command (generated from the server's tools/list),
// grouped gh-style as `bluejay <resource> <action>`, plus a few hand-written workflows.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MCP_URL } from "./const.js";
import { questionHidden } from "./ui.js";
import { browserLogin, refresh, type OAuth } from "./oauth.js";

type Schema = { type?: string | string[]; anyOf?: Schema[]; items?: Schema; description?: string; enum?: unknown[]; default?: unknown };
type Tool = {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, Schema>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};
type Config = { apiKey?: string; orgId?: string; oauth?: OAuth };

const DIR = path.join(os.homedir(), ".bluejay");
const CONFIG = path.join(DIR, "config.json");
const url = process.env.BLUEJAY_MCP_URL || MCP_URL;
const cache = path.join(DIR, `tools-${Buffer.from(url).toString("base64url")}.json`);
const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return undefined; } };
const config: Config = readJson(CONFIG) ?? {};
const save = () => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2), { mode: 0o600 }); fs.chmodSync(CONFIG, 0o600); };
const die = (msg: string, code = 1): never => { process.stderr.write(msg + "\n"); process.exit(code); };
const out = (s: string) => process.stdout.write(s + "\n");
const err = (s: string) => process.stderr.write(s + "\n");

// ---- global flags, stripped before a tool sees its args ----
const G = { json: false, jq: undefined as string | undefined, yes: false, help: false, limit: 30 };
function takeGlobals(argv: string[]) {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") G.json = true;
    else if (a === "--yes" || a === "-y") G.yes = true;
    else if (a === "--help" || a === "-h") G.help = true;
    else if (a === "--jq") G.jq = argv[++i] ?? die("--jq needs an expression");
    else if (a.startsWith("--jq=")) G.jq = a.slice(5);
    else rest.push(a);
  }
  return rest;
}

// ---- auth: env key > saved key > browser-login token (refreshed when near expiry) ----
async function authHeaders(): Promise<Record<string, string>> {
  const org = process.env.BLUEJAY_ORG_ID || config.orgId;
  const base: Record<string, string> = org ? { "X-Organization-Id": org } : {};
  const key = process.env.BLUEJAY_API_KEY || config.apiKey;
  if (key) return { ...base, "X-API-Key": key };
  if (config.oauth) {
    if (config.oauth.expires_at - 60_000 < Date.now()) {
      config.oauth = await refresh(config.oauth).catch(() => die("Session expired. Run `bluejay login`."));
      save();
    }
    return { ...base, Authorization: `Bearer ${config.oauth.access_token}` };
  }
  return die("Not logged in. Run `bluejay login` (or set BLUEJAY_API_KEY).");
}

async function rpc(method: string, params: object) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(await authHeaders()) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error", // never resend credentials to a redirect target
  });
  const body = await res.text();
  if (res.status === 401) die("Unauthorized. Run `bluejay login` or check BLUEJAY_API_KEY.");
  if (!res.ok) die(`HTTP ${res.status}: ${body.slice(0, 500)}`);
  // stateless streamable-http answers with either plain JSON or one SSE `data:` event
  const raw = res.headers.get("content-type")?.includes("event-stream")
    ? body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop() ?? ""
    : body;
  const msg = JSON.parse(raw);
  if (msg.error) die(`Error: ${msg.error.message}`);
  return msg.result;
}

async function tools(fresh = false): Promise<Tool[]> {
  const hit = readJson(cache);
  if (!fresh && hit && Date.now() - hit.at < 3600_000) return hit.tools;
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await rpc("tools/list", cursor ? { cursor } : {});
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), tools }));
  return tools;
}

// call a tool and return its parsed text payload (throws on isError)
async function call(name: string, args: object) {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = (r.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("\n");
  if (r.isError) die(text || `${name} failed`);
  try { return JSON.parse(text); } catch { return text || r.structuredContent; }
}

// ---- schema-driven args ----
const typeOf = (s: Schema = {}): string => {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  return t ?? s.anyOf?.map(typeOf).find((x) => x !== "null") ?? "string";
};
const itemsOf = (s: Schema = {}): Schema | undefined => s.items ?? s.anyOf?.find((x) => x.items)?.items;
const dash = (s: string) => s.replace(/_/g, "-");
export const summary = (s = "", w = 80) => {
  const t = s.trim().split(/\n\s*\n/)[0].replace(/\s+/g, " ").split(/\s*[(,:]?\s*(?:via\s+)?(?:Bluejay\s+)?\b(?:GET|POST|PUT|PATCH|DELETE) \//)[0].split(/(?<=\.)\s/)[0].replace(/[\s,:;.]+$/, "");
  return t.length <= w ? t : t.slice(0, t.lastIndexOf(" ", w - 1)) + "…";
};

export function coerce(v: string, s: Schema | undefined): unknown {
  if (v.startsWith("@") && fs.existsSync(v.slice(1))) v = fs.readFileSync(v.slice(1), "utf8");
  const t = typeOf(s);
  if (t === "integer" || t === "number") {
    const n = v.trim() ? Number(v) : NaN;
    if (Number.isNaN(n)) die(`Expected a number, got "${v}"`);
    return n;
  }
  if (t === "boolean") {
    if (/^(true|1|yes)$/i.test(v)) return true;
    if (/^(false|0|no)$/i.test(v)) return false;
    die(`Expected true or false, got "${v}"`);
  }
  if (t === "array") {
    if (v.trim().startsWith("[")) return JSON.parse(v);
    return v.split(",").map((x) => coerce(x.trim(), itemsOf(s)));
  }
  // A schema that only points at shared definitions ($ref) has no type: take JSON when given JSON.
  const typed = (x: Schema = {}): boolean => !!x.type || !!x.anyOf?.some((y) => typed(y));
  if (t === "object" || (!typed(s) && /^\s*[{[]/.test(v))) return JSON.parse(v);
  return v;
}

const readInput = (v: string) =>
  JSON.parse(v === "-" ? fs.readFileSync(0, "utf8") : v.startsWith("@") ? fs.readFileSync(v.slice(1), "utf8") : v);

// --flag value | --flag=value | bare --flag (boolean) | repeated --flag (array) | --input JSON|@file|-
// | positionals fill required params in order
export function parseArgs(argv: string[], tool: Tool) {
  const props = tool.inputSchema.properties ?? {};
  const find = (k: string) =>
    Object.keys(props).find((p) => p === k || dash(p) === k) ?? die(`Unknown option --${k}. See \`bluejay ${dash(tool.name)} --help\`.`);
  const args: Record<string, unknown> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    let [k, v] = a.slice(2).split(/=(.*)/s);
    if (k === "input") { Object.assign(args, readInput(v ?? argv[++i] ?? die("--input needs JSON, @file or -"))); continue; }
    const name = find(k);
    const s = props[name];
    if (v === undefined) v = typeOf(s) === "boolean" && !/^(true|false|1|0|yes|no)$/i.test(argv[i + 1] ?? "") ? "true" : argv[++i];
    if (v === undefined) die(`--${k} needs a value`);
    const val = coerce(v, s);
    args[name] = typeOf(s) === "array" && Array.isArray(args[name]) ? [...(args[name] as unknown[]), ...(val as unknown[])] : val;
  }
  const open = (tool.inputSchema.required ?? []).filter((r) => !(r in args));
  if (positional.length > open.length) die(`Unexpected argument ${positional.slice(open.length).map((p) => `"${p}"`).join(", ")}. See \`--help\` for options.`);
  positional.forEach((v, i) => (args[open[i]] = coerce(v, props[open[i]])));
  const missing = open.slice(positional.length);
  if (missing.length) die(`Missing ${missing.map((m) => `<${dash(m)}>`).join(" ")}. Add --help to see what it takes.`);
  return args;
}

// ---- noun-verb grouping: list_simulations / get_simulation -> `simulation list|get` ----
// A tool joins a group when another tool shares its resource; the rest stay flat commands.
// One entry per tool: the command to type, what it does, its required args, whether it asks first.
export function catalog(list: Tool[]) {
  const byTool = new Map([...groupTools(list)].flatMap(([res, acts]) => [...acts].map(([verb, name]) => [name, `${res} ${verb}`] as const)));
  return list
    .map((t) => ({ command: byTool.get(t.name) ?? dash(t.name), tool: t.name, summary: summary(t.description, 1000), required: (t.inputSchema.required ?? []).map(dash), confirms: risky(t) }))
    .sort((a, b) => a.command.localeCompare(b.command));
}

// Tools whose generated name reads wrong as a command.
const RENAME: Record<string, [string, string]> = {
  get_simulation_runs: ["simulation-run", "list"],
  get_simulation_results: ["simulation-run", "results"],
  get_simulation_result: ["simulation-run", "result"],
  get_simulation_transcript: ["simulation-run", "transcript"],
};

export function groupTools(list: Tool[]) {
  const rest = (n: string) => n.slice(n.indexOf("_") + 1);
  const singular = (r: string) => (/(ch|sh|x)es(_v\d+)?$/.test(r) ? r.replace(/es(_v\d+)?$/, "$1") : r.replace(/([^s])s(_v\d+)?$/, "$1$2"));
  const named = list.filter((t) => t.name.includes("_"));
  const rests = new Set([...named.map((t) => rest(t.name)), ...named.filter((t) => t.name.startsWith("list_")).map((t) => singular(rest(t.name)))]);
  const byRes = new Map<string, Map<string, string>>();
  for (const t of list) {
    if (!t.name.includes("_")) continue;
    const verb = t.name.split("_")[0];
    const r = rest(t.name);
    const sing = singular(r);
    const [res, act] = RENAME[t.name] ?? [dash(verb === "list" || rests.has(sing) ? sing : r), verb];
    if (!byRes.has(res)) byRes.set(res, new Map());
    byRes.get(res)!.set(act, t.name);
  }
  return new Map([...byRes].filter(([, acts]) => acts.size > 1));
}

// Ask before anything that spends credits, reaches the customer's agent, or can't be undone.
export const risky = (t: Tool) => /^(delete|release|end|merge|push|queue|start|send)_/.test(t.name);

async function confirm(what: string) {
  if (G.yes) return;
  if (!process.stdin.isTTY) die(`Not run: ${what}. Pass --yes to confirm without a terminal.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const a = await new Promise<string>((r) => rl.question(`${what[0].toUpperCase()}${what.slice(1)}? [y/N] `, r));
  rl.close();
  if (!/^y(es)?$/i.test(a.trim())) die("Cancelled.");
}

// ---- output: tables for lists on a terminal, JSON when piped or --json, jq filter with --jq ----
function table(rows: Record<string, unknown>[]) {
  if (!rows.length) return "(none)";
  const scalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
  const keys = [...new Set(rows.slice(0, 20).flatMap((r) => Object.keys(r).filter((k) => scalar(r[k]))))];
  keys.sort((a, b) => (a === "id" ? -1 : b === "id" ? 1 : a === "name" ? -1 : b === "name" ? 1 : 0));
  const cell = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)[\d:.]*(Z|[+-]\d\d:?\d\d)?$/, "$1 $2").replace(/\s+/g, " "));
  const width = process.stdout.columns || 120;
  const cols: { k: string; w: number }[] = [];
  let used = 0;
  for (const k of keys) {
    const full = Math.max(k.length, ...rows.map((r) => cell(r[k]).length));
    const w = k === keys[keys.length - 1] ? Math.min(full, Math.max(k.length, width - used)) : Math.min(48, full);
    if (used + w > width && cols.length) break;
    cols.push({ k, w });
    used += w + 2;
  }
  const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w));
  return [cols.map((c) => fit(c.k.toUpperCase(), c.w)).join("  "), ...rows.map((r) => cols.map((c) => fit(cell(r[c.k]), c.w)).join("  "))].join("\n").replace(/ +$/gm, "");
}

function emit(data: unknown) {
  if (G.jq) {
    const r = spawnSync("jq", ["-r", G.jq], { input: JSON.stringify(data), stdio: ["pipe", "inherit", "inherit"] });
    if (r.error) die("--jq needs jq installed (brew install jq).");
    process.exit(r.status ?? 1);
  }
  if (G.json || !process.stdout.isTTY || typeof data !== "object" || data === null) {
    return out(typeof data === "string" ? data : JSON.stringify(data, null, 2));
  }
  const lists = Object.entries(data).filter(([, v]) => Array.isArray(v) && v.every((x) => x && typeof x === "object" && !Array.isArray(x)));
  if (Array.isArray(data)) return emit({ items: data });
  const full = lists.filter(([, v]) => (v as unknown[]).length);
  const pick = full.length === 1 ? full[0] : !full.length && lists.length === 1 ? lists[0] : undefined;
  if (!pick) return out(JSON.stringify(data, null, 2));
  const rows = pick[1] as Record<string, unknown>[];
  const shown = G.limit ? rows.slice(0, G.limit) : rows;
  out(table(shown));
  const d = data as Record<string, unknown>;
  const total = typeof d.total_count === "number" ? d.total_count : typeof d.total === "number" ? d.total : rows.length;
  const page = Number(d.page), pages = Number(d.total_pages);
  if (pages > page) err(`\nShowing ${shown.length} of ${total} (page ${page} of ${pages}). Next: --page ${page + 1}`);
  else if (shown.length < total) err(`\nShowing ${shown.length} of ${total}${total === rows.length && d.total_count === undefined && d.total === undefined ? " returned" : ""}. --limit 0 shows all.`);
}

// ---- help ----
function toolHelp(t: Tool, cmd: string) {
  const req = new Set(t.inputSchema.required ?? []);
  const props = Object.entries(t.inputSchema.properties ?? {});
  const pos = [...req].map((r) => `<${dash(r)}>`).join(" ");
  let s = `bluejay ${cmd} ${pos}${props.length > req.size ? " [options]" : ""}\n\n${(t.description ?? "").trim()}\n`;
  if (props.length) s += "\nOptions:\n";
  for (const [k, p] of props) {
    const ty = typeOf(p) + (typeOf(p) === "array" ? ` of ${typeOf(itemsOf(p))}` : "");
    const extra = [req.has(k) ? "required" : "", p.enum ? `one of ${p.enum.join("|")}` : "", p.default !== undefined && p.default !== null ? `default ${JSON.stringify(p.default)}` : ""].filter(Boolean).join(", ");
    s += `  --${dash(k)} <${ty}>${extra ? `  (${extra})` : ""}\n`;
    if (p.description) s += `      ${p.description.trim().replace(/\n/g, "\n      ")}\n`;
  }
  s += `\nGlobal:\n  --input <json|@file|->  arguments as JSON (merged with flags)\n  --json  --jq <expr>     JSON output, optionally filtered with jq\n`;
  if (risky(t)) s += "  --yes                   skip the confirmation prompt (required when not on a terminal)\n";
  return s;
}

const HELP = (groups: Map<string, Map<string, string>>) => `Bluejay from the terminal. Every MCP tool is a command.

Usage: bluejay <resource> <action> [args] [--flags]

Resources:
${[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([g, a]) => `  ${g.padEnd(26)}${[...a.keys()].sort().join(", ")}`).join("\n")}

Workflows:
  run <simulation-id> [--watch]    queue a run; --watch waits and exits 1 if it fails
  watch <run-id>                   follow a run to the end, print results, exit 1 if it fails

Other:
  login [--with-token]             log in in the browser, or pipe an API key on stdin
  logout                           forget saved credentials
  auth status | auth token         show who you are logged in as | print the credential
  help --all [--json]              every command with what it does, one per line
  tools [filter] [--json]          every command, flat (schemas with --json)
  api <METHOD> <path> [--input]    call the REST API directly, e.g. bluejay api GET /v1/all-agents
  completion <zsh|bash>            shell completion script

Global flags: --json, --jq <expr>, --limit <n> (table rows, default 30), --yes, --help
Env: BLUEJAY_API_KEY, BLUEJAY_ORG_ID, BLUEJAY_MCP_URL (default ${MCP_URL})
Examples:
  bluejay agent list
  bluejay simulation get 40294 --json
  bluejay run 40294 --watch --min-success-rate 80
  bluejay digital-human create --input @dhs.json
`;

// ---- workflows ----
async function watch(runId: string, opts: { min: number; interval: number; timeout: number }) {
  const deadline = Date.now() + opts.timeout * 60_000;
  let run: Record<string, any> = {};
  for (;;) {
    run = (await call("get_simulation_results", { simulation_run_id: runId, limit: 1 })).simulation_run ?? {};
    const line = `${run.status ?? "?"}  ${run.tests_completed ?? 0}/${run.total_tests ?? "?"} done  ${run.tests_passed ?? 0} passed  ${run.eval_failed ?? 0} failed evals  ${run.tests_failed ?? 0} errors`;
    process.stderr.write(process.stderr.isTTY ? `\r\x1b[2K${line}` : line + "\n");
    if (run.status !== "RUNNING") break;
    if (Date.now() > deadline) { err(""); die(`Timed out after ${opts.timeout} min. Run \`bluejay watch ${runId}\` to keep following.`); }
    await new Promise((r) => setTimeout(r, opts.interval * 1000));
  }
  if (process.stderr.isTTY) err("");
  const rows: Record<string, any>[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = (await call("get_simulation_results", { simulation_run_id: runId, limit: 100, offset })).simulation_results ?? [];
    rows.push(...page);
    if (page.length < 100) break;
  }
  const rate = run.success_rate ?? (run.total_tests ? (100 * (run.tests_passed ?? 0)) / run.total_tests : 0);
  if (G.json || G.jq || !process.stdout.isTTY) emit({ simulation_run: run, simulation_results: rows });
  else {
    out(table(rows.map((r) => {
      const e = r.evaluations?.[0] ?? {};
      return { id: r.id, digital_human: r.digital_human_id, persona: r.persona_name, status: r.status, secs: r.duration, goal: e.goal_success === undefined ? "" : e.goal_success ? "pass" : "FAIL", reason: e.goal_reasoning ?? r.error_message };
    })));
    out(`\n${run.tests_passed ?? 0}/${run.total_tests ?? 0} passed (${rate.toFixed(1)}%)  ${run.run_url ?? ""}`);
  }
  if (rate < opts.min) die(`Success rate ${rate.toFixed(1)}% is below ${opts.min}%.`);
}

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
export function parseDays(v: string): string[] {
  const at = (d: string) => DAYS.findIndex((x) => x.startsWith(d.trim().toLowerCase().slice(0, 3))) + 1 || die(`Unknown day "${d}". Use mon, tue, ... or mon-fri.`);
  if (/^weekdays?$/i.test(v)) v = "mon-fri";
  if (/^weekends?$/i.test(v)) v = "sat-sun";
  return v.split(",").flatMap((part) => {
    const [a, b = a] = part.split("-");
    const [i, j] = [at(a) - 1, at(b) - 1];
    return j < i ? die(`"${part}" runs backwards. Use mon-fri or a list like fri,sat,sun.`) : DAYS.slice(i, j + 1);
  });
}

// `--daily 09:00`, `--every 6h|15m`, `--cron "<expr>"`, `--days mon-fri` -> `--schedule <json>`
export const SCHEDULE_HELP = `  --daily <HH:MM>         run once a day at this UTC time
  --every <6h|15m>        run every N hours or minutes
  --cron <expression>     run on a cron expression, in UTC
  --days <mon-fri>        only on these days: mon,wed,fri, mon-fri, weekdays
`;
export function scheduleFlags(argv: string[]): string[] {
  const take = (name: string) => {
    const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (i === -1) return undefined;
    const v = argv[i].includes("=") ? argv[i].slice(argv[i].indexOf("=") + 1) : argv[i + 1];
    argv.splice(i, argv[i].includes("=") ? 1 : 2);
    return v ?? die(`--${name} needs a value`);
  };
  const [daily, every, cron, days] = [take("daily"), take("every"), take("cron"), take("days")];
  if ([daily, every, cron].filter(Boolean).length > 1) die("Pass one of --daily, --every or --cron.");
  const window = days ? { window: { days: parseDays(days) } } : {};
  let schedule: object | undefined;
  if (daily) schedule = /^\d{1,2}:\d{2}$/.test(daily) ? { frequency: "daily", time: daily.padStart(5, "0"), ...window } : die(`--daily needs a time like 09:00, got "${daily}"`);
  if (every) {
    const m = /^(\d+)\s*(h|m)$/i.exec(every) ?? die(`--every needs a number and h or m, like 6h or 15m, got "${every}"`);
    schedule = { frequency: m[2].toLowerCase() === "h" ? "every_n_hours" : "every_n_minutes", interval: Number(m[1]), ...window };
  }
  if (cron) schedule = days ? die("Put the days in the cron expression.") : { frequency: "cron", expression: cron };
  if (!schedule && days) die("--days goes with --daily or --every.");
  return schedule ? [...argv, "--schedule", JSON.stringify(schedule)] : argv;
}

function takeOpt(argv: string[], name: string, dflt: number) {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return dflt;
  const v = argv[i].includes("=") ? argv[i].split("=")[1] : argv[i + 1];
  argv.splice(i, argv[i].includes("=") ? 1 : 2);
  return !v?.trim() || Number.isNaN(Number(v)) ? die(`--${name} needs a number`) : Number(v);
}

async function api(argv: string[]) {
  const [method = "GET", p] = argv[0]?.startsWith("/") ? ["GET", argv[0]] : argv;
  if (!p?.startsWith("/")) die("Usage: bluejay api <METHOD> </path> [--input <json|@file|->]");
  const i = argv.indexOf("--input");
  const body = i === -1 ? undefined : JSON.stringify(readInput(argv[i + 1] ?? die("--input needs a value")));
  const target = new URL(p, new URL(url).origin);
  if (target.origin !== new URL(url).origin) die("Path must stay on the Bluejay API host.");
  const res = await fetch(target, { method: method.toUpperCase(), headers: { "Content-Type": "application/json", ...(await authHeaders()) }, body, redirect: "error" });
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) die(`HTTP ${res.status}: ${typeof data === "string" ? data.slice(0, 500) : JSON.stringify(data, null, 2)}`);
  emit(data);
}

// Levenshtein distance, for "did you mean"
const edits = (a: string, b: string) => {
  let prev = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
};

const BUILTINS = ["run", "watch", "login", "logout", "auth", "tools", "api", "completion", "help"];

function complete(words: string[], list: Tool[]) {
  const groups = groupTools(list);
  if (words.length <= 1) return [...BUILTINS, ...groups.keys(), ...list.map((t) => dash(t.name))];
  const acts = groups.get(words[0]);
  if (acts && words.length === 2) return [...acts.keys()];
  const name = acts?.get(words[1]) ?? words[0].replace(/-/g, "_");
  const t = list.find((x) => x.name === name);
  return [...Object.keys(t?.inputSchema.properties ?? {}).map((k) => `--${dash(k)}`), "--input", "--json", "--jq", "--yes", "--help"];
}

const COMPLETION: Record<string, string> = {
  zsh: `#compdef bluejay\n_bluejay() { compadd -- \${(f)"$(bluejay __complete \${words[2,CURRENT]} 2>/dev/null)"} }\ncompdef _bluejay bluejay\n`,
  bash: `_bluejay() { COMPREPLY=($(compgen -W "$(bluejay __complete "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)" -- "\${COMP_WORDS[COMP_CWORD]}")); }\ncomplete -F _bluejay bluejay\n`,
};

// ---- entry ----
async function main() {
  const raw = process.argv.slice(2);
  // plain names only: bash's compgen -W would expand $(...) in a server-supplied name
  if (raw[0] === "__complete") return out(complete(raw.slice(1), readJson(cache)?.tools ?? []).filter((w) => /^[\w-]+$/.test(w)).join("\n"));
  const argv = takeGlobals(raw);
  const [cmd, ...rest] = argv;
  if (cmd === "--version" || cmd === "-v") return out(readJson(fileURLToPath(new URL("../package.json", import.meta.url)))?.version ?? "?");
  if (cmd === "completion") return void process.stdout.write(COMPLETION[rest[0]] ?? die("Usage: bluejay completion <zsh|bash>\n  zsh:  bluejay completion zsh > \"${fpath[1]}/_bluejay\"\n  bash: echo 'source <(bluejay completion bash)' >> ~/.bashrc"));

  if (cmd === "login") {
    if (rest.includes("--with-token")) {
      const key = fs.readFileSync(0, "utf8").trim() || die("No key on stdin. Usage: echo $KEY | bluejay login --with-token");
      process.env.BLUEJAY_API_KEY = key;
      await tools(true); // verifies the key
      Object.assign(config, { apiKey: key, oauth: undefined });
    } else {
      if (process.env.BLUEJAY_API_KEY) err("Note: BLUEJAY_API_KEY is set and takes precedence over the browser login.");
      config.oauth = await browserLogin(url);
      delete config.apiKey;
      save();
      await tools(true); // verifies the token
    }
    save();
    return out("Logged in.");
  }
  if (cmd === "logout") {
    delete config.apiKey;
    delete config.oauth;
    save();
    return out("Logged out.");
  }
  if (cmd === "auth") {
    const source = process.env.BLUEJAY_API_KEY ? "BLUEJAY_API_KEY" : config.apiKey ? `API key in ${CONFIG}` : config.oauth ? "browser login" : "";
    if (!source) die("Not logged in. Run `bluejay login`.");
    const h = await authHeaders();
    if (rest[0] === "token") return out(h["X-API-Key"] ?? h.Authorization.slice(7));
    if (rest[0] !== "status") die("Usage: bluejay auth <status|token>");
    const { workspaces = [] } = await call("list_workspaces", {});
    if (G.json || G.jq) return emit({ source, url, org: h["X-Organization-Id"] ?? null, workspaces });
    out(`Logged in to ${url}\n  via ${source}${h["X-API-Key"] ? ` (${h["X-API-Key"].slice(0, 6)}…)` : ""}\n  workspaces: ${workspaces.map((w: { name: string; is_default?: boolean }) => w.name + (w.is_default ? " (default)" : "")).join(", ")}`);
    return;
  }

  const list = await tools();
  const groups = groupTools(list);
  if ((!cmd || cmd === "help") && rest[0] === "--all") {
    const all = catalog(list);
    if (G.json || G.jq) return emit(all);
    const w = Math.max(...all.map((c) => (c.command + c.required.map((a) => ` <${a}>`).join("")).length));
    const room = Math.max(40, (process.stdout.columns || 160) - w - 2);
    return out(all.map((c) => {
      const text = c.summary + (c.confirms ? " (asks first)" : "");
      return `${(c.command + c.required.map((a) => ` <${a}>`).join("")).padEnd(w + 2)}${text.length > room ? text.slice(0, room - 1) + "…" : text}`;
    }).join("\n"));
  }
  if (!cmd || cmd === "help") return void process.stdout.write(HELP(groups));

  if (cmd === "tools") {
    const hits = (await tools(true)).filter((t) => !rest[0] || t.name.includes(rest[0].replace(/-/g, "_")));
    if (G.json || G.jq) return emit(hits);
    const w = Math.max(...hits.map((t) => t.name.length));
    for (const t of hits.sort((a, b) => a.name.localeCompare(b.name))) out(`  ${dash(t.name).padEnd(w + 2)}${summary(t.description)}`);
    return;
  }
  if (cmd === "api") return api(rest);
  if (cmd === "watch" || cmd === "run") {
    const min = takeOpt(rest, "min-success-rate", 100);
    const interval = takeOpt(rest, "interval", 5);
    const timeout = takeOpt(rest, "timeout", 60);
    if (cmd === "watch") {
      if (G.help || !rest[0]) return out("Usage: bluejay watch <run-id> [--min-success-rate 100] [--interval 5] [--timeout 60]");
      return watch(rest[0], { min, interval, timeout });
    }
    const queue = list.find((t) => t.name === "queue_simulation_run") ?? die("This server has no queue_simulation_run tool.");
    const doWatch = rest.includes("--watch");
    if (G.help) return out(toolHelp(queue, "run") + "  --watch                 wait for the run, print results, exit 1 below --min-success-rate (default 100)\n");
    const args = parseArgs(rest.filter((a) => a !== "--watch"), queue);
    await confirm(`queue simulation ${args.simulation_id}${args.digital_human_ids ? ` (${(args.digital_human_ids as unknown[]).length} digital humans)` : ""}, places real calls and spends credits`);
    const queued = await call(queue.name, args);
    if (!doWatch) return emit(queued);
    err(`Queued run ${queued.simulation_run_id}${queued.run_url ? `  ${queued.run_url}` : ""}`);
    return watch(String(queued.simulation_run_id), { min, interval, timeout });
  }

  // `<resource> <action>` or a flat tool name
  const acts = groups.get(cmd);
  let label = cmd;
  let name = cmd.replace(/-/g, "_");
  let args = rest;
  if (acts) {
    if (!rest[0] || !acts.has(rest[0])) {
      if (rest[0] && !G.help) err(`Unknown action "${rest[0]}" for ${cmd}.\n`);
      return out(`bluejay ${cmd} <action>\n\n${[...acts].sort().map(([a, n]) => `  ${a.padEnd(14)}${summary(list.find((t) => t.name === n)?.description)}`).join("\n")}`);
    }
    name = acts.get(rest[0])!;
    label = `${cmd} ${rest[0]}`;
    args = rest.slice(1);
  }
  let tool = list.find((t) => t.name === name) ?? (await tools(true)).find((t) => t.name === name);
  if (!tool) {
    const near = [...BUILTINS, ...groups.keys(), ...list.map((t) => dash(t.name))].filter((n) => n.includes(cmd) || edits(n, cmd) <= 2).slice(0, 5);
    return die(`Unknown command "${cmd}".${near.length ? ` Did you mean: ${near.join(", ")}?` : ""} Run \`bluejay help\`.`);
  }
  const isSchedule = /^(create|update)_schedule$/.test(tool.name);
  if (G.help) return void process.stdout.write(toolHelp(tool, label) + (isSchedule ? `\nShortcuts for --schedule:\n${SCHEDULE_HELP}` : ""));
  if (isSchedule) args = scheduleFlags([...args]);
  if (!tool.inputSchema.properties?.limit) G.limit = takeOpt(args, "limit", 30);
  const parsed = parseArgs(args, tool);
  if (tool.inputSchema.properties?.page_size && parsed.page_size === undefined && G.limit) parsed.page_size = G.limit;
  if (risky(tool)) await confirm(`${label} ${Object.entries(parsed).map(([k, v]) => `${dash(k)}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" ")}`);
  emit(await call(tool.name, parsed));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)))
  main().catch((e) => die(e instanceof Error ? e.message : String(e)));
