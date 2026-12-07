#!/usr/bin/env node
// `bluejay <tool> [args]`: every Bluejay MCP tool as a CLI command, generated from the server's tools/list.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MCP_URL } from "./const.js";
import { questionHidden } from "./ui.js";

type Schema = { type?: string | string[]; anyOf?: Schema[]; items?: Schema; description?: string; enum?: unknown[]; default?: unknown };
type Tool = { name: string; description?: string; inputSchema: { properties?: Record<string, Schema>; required?: string[] } };

const DIR = path.join(os.homedir(), ".bluejay");
const CONFIG = path.join(DIR, "config.json");
const url = process.env.BLUEJAY_MCP_URL || MCP_URL;
const cache = path.join(DIR, `tools-${Buffer.from(url).toString("base64url")}.json`);
const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return undefined; } };
const config: { apiKey?: string; orgId?: string } = readJson(CONFIG) ?? {};
const die = (msg: string, code = 1): never => { process.stderr.write(msg + "\n"); process.exit(code); };

async function rpc(method: string, params: object) {
  const key = process.env.BLUEJAY_API_KEY || config.apiKey;
  if (!key) die("Not logged in. Run `bluejay login` or set BLUEJAY_API_KEY.");
  const org = process.env.BLUEJAY_ORG_ID || config.orgId;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-API-Key": key!,
      ...(org ? { "X-Organization-Id": org } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error", // never resend the key to a redirect target
  });
  const body = await res.text();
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
  const { tools } = await rpc("tools/list", {});
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), tools }));
  return tools;
}

const typeOf = (s: Schema = {}): string => {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  return t ?? s.anyOf?.map(typeOf).find((x) => x !== "null") ?? "string";
};
const itemsOf = (s: Schema = {}): Schema | undefined => s.items ?? s.anyOf?.find((x) => x.items)?.items;
const dash = (s: string) => s.replace(/_/g, "-");
const firstLine = (s = "") => s.trim().split("\n")[0];

export function coerce(v: string, s: Schema | undefined): unknown {
  const t = typeOf(s);
  if (t === "integer" || t === "number") {
    const n = Number(v);
    if (Number.isNaN(n)) die(`Expected a number, got "${v}"`);
    return n;
  }
  if (t === "boolean") return !["false", "0", "no"].includes(v.toLowerCase());
  if (t === "array") {
    if (v.trim().startsWith("[")) return JSON.parse(v);
    return v.split(",").map((x) => coerce(x.trim(), itemsOf(s)));
  }
  if (t === "object") return JSON.parse(v);
  return v;
}

// --flag value | --flag=value | bare --flag (boolean) | repeated --flag (array) | positionals fill required params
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
    if (k === "json") { Object.assign(args, JSON.parse(v ?? argv[++i])); continue; }
    const name = find(k);
    const s = props[name];
    if (v === undefined) v = typeOf(s) === "boolean" && !/^(true|false)$/.test(argv[i + 1] ?? "") ? "true" : argv[++i];
    if (v === undefined) die(`--${k} needs a value`);
    const val = coerce(v, s);
    args[name] = typeOf(s) === "array" && Array.isArray(args[name]) ? [...(args[name] as unknown[]), ...(val as unknown[])] : val;
  }
  const open = (tool.inputSchema.required ?? []).filter((r) => !(r in args));
  if (positional.length > open.length) die(`Too many positional args for ${dash(tool.name)}. Use --flags.`);
  positional.forEach((v, i) => (args[open[i]] = coerce(v, props[open[i]])));
  return args;
}

function toolHelp(t: Tool) {
  const req = new Set(t.inputSchema.required ?? []);
  const props = Object.entries(t.inputSchema.properties ?? {});
  const pos = [...req].map((r) => `<${dash(r)}>`).join(" ");
  let out = `bluejay ${dash(t.name)} ${pos}${props.length > req.size ? " [options]" : ""}\n\n${(t.description ?? "").trim()}\n`;
  if (props.length) out += "\nOptions:\n";
  for (const [k, s] of props) {
    const t2 = typeOf(s) + (typeOf(s) === "array" ? ` of ${typeOf(itemsOf(s))}` : "");
    const extra = [req.has(k) ? "required" : "", s.enum ? `one of ${s.enum.join("|")}` : "", s.default !== undefined && s.default !== null ? `default ${JSON.stringify(s.default)}` : ""].filter(Boolean).join(", ");
    out += `  --${dash(k)} <${t2}>${extra ? `  (${extra})` : ""}\n`;
    if (s.description) out += `      ${s.description.trim().replace(/\n/g, "\n      ")}\n`;
  }
  out += "\n  --json '<object>'  pass arguments as JSON (merged with flags)\n";
  return out;
}

const HELP = `Usage: bluejay <command> [args] [--flags]

  bluejay login                 save your API key (or set BLUEJAY_API_KEY)
  bluejay logout                forget the saved key
  bluejay tools [filter]        list every command (one per MCP tool)
  bluejay <command> --help      show a command's options
  bluejay <command> ...         run it; prints JSON

Env: BLUEJAY_API_KEY, BLUEJAY_ORG_ID (workspace), BLUEJAY_MCP_URL (default ${MCP_URL})
First-time setup of MCP + skills in your coding tools: npx bluejay-onboard
`;

function print(result: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean }) {
  const text = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  let out = text;
  try { out = JSON.stringify(JSON.parse(text), null, 2); } catch {
    if (!text && result.structuredContent !== undefined) out = JSON.stringify(result.structuredContent, null, 2);
  }
  (result.isError ? process.stderr : process.stdout).write(out + "\n");
  if (result.isError) process.exit(1);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return void process.stdout.write(HELP);
  if (cmd === "--version" || cmd === "-v") return void process.stdout.write(`${readJson(new URL("../package.json", import.meta.url).pathname)?.version ?? "?"}\n`);

  if (cmd === "login") {
    const key = rest[0] || process.env.BLUEJAY_API_KEY ||
      (process.stdin.isTTY ? (await questionHidden("Bluejay API key (app.getbluejay.ai/settings/api-keys): ")).trim() : "");
    if (!key) die("No key given.");
    process.env.BLUEJAY_API_KEY = key;
    await tools(true); // verifies the key
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(CONFIG, JSON.stringify({ ...config, apiKey: key }, null, 2), { mode: 0o600 });
    fs.chmodSync(CONFIG, 0o600);
    return void process.stdout.write(`Logged in. Key saved to ${CONFIG}\n`);
  }
  if (cmd === "logout") {
    fs.writeFileSync(CONFIG, JSON.stringify({ ...config, apiKey: undefined }, null, 2), { mode: 0o600 });
    return void process.stdout.write("Logged out.\n");
  }
  if (cmd === "tools") {
    const list = (await tools(true)).filter((t) => !rest[0] || t.name.includes(rest[0].replace(/-/g, "_")));
    const w = Math.max(...list.map((t) => t.name.length));
    for (const t of list.sort((a, b) => a.name.localeCompare(b.name)))
      process.stdout.write(`  ${dash(t.name).padEnd(w + 2)}${firstLine(t.description).slice(0, 100)}\n`);
    return;
  }

  const name = cmd.replace(/-/g, "_");
  let tool = (await tools()).find((t) => t.name === name);
  tool ??= (await tools(true)).find((t) => t.name === name);
  if (!tool) die(`Unknown command "${cmd}". Run \`bluejay tools\` to see them all.`);
  if (rest.includes("--help") || rest.includes("-h")) return void process.stdout.write(toolHelp(tool!));
  print(await rpc("tools/call", { name, arguments: parseArgs(rest, tool!) }));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname))
  main().catch((e) => die(e instanceof Error ? e.message : String(e)));
