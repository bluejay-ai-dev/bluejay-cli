import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, groupTools, risky } from "../dist/bluejay.js";

const tool = {
  name: "update_simulation",
  inputSchema: {
    required: ["simulation_id"],
    properties: {
      simulation_id: { type: "integer" },
      name: { anyOf: [{ type: "string" }, { type: "null" }] },
      digital_human_ids: { anyOf: [{ type: "array", items: { type: "integer" } }, { type: "null" }] },
      tags: { type: "array", items: { type: "string" } },
      enabled: { type: "boolean" },
      config: { type: "object" },
    },
  },
};

test("flags coerce by schema, positionals fill required", () => {
  assert.deepEqual(
    parseArgs(["42", "--name", "x", "--digital-human-ids", "1,2", "--enabled", "--config={\"a\":1}", "--tags", "a", "--tags", "b,c"], tool),
    { simulation_id: 42, name: "x", digital_human_ids: [1, 2], enabled: true, config: { a: 1 }, tags: ["a", "b", "c"] },
  );
});

test("--input merges and explicit false works", () => {
  assert.deepEqual(parseArgs(["--input", '{"simulation_id":7}', "--enabled", "false"], tool), { simulation_id: 7, enabled: false });
  assert.deepEqual(parseArgs(["--digital_human_ids", "[3]", "--simulation-id=1"], tool), { simulation_id: 1, digital_human_ids: [3] });
});

test("tools group into resource/action, singletons stay flat", () => {
  const t = (name) => ({ name, inputSchema: {} });
  const g = groupTools(["list_simulations", "get_simulation", "queue_simulation_run", "get_simulation_runs", "list_uptime_monitors_v2",
    "get_uptime_monitor_v2", "get_uptime_monitor_series", "evaluate", "bulk_set_digital_human_simulations", "list_elevenlabs_branches", "merge_elevenlabs_branches"].map(t));
  assert.deepEqual([...g.get("simulation")], [["list", "list_simulations"], ["get", "get_simulation"]]);
  assert.deepEqual([...g.get("simulation-run")], [["queue", "queue_simulation_run"], ["list", "get_simulation_runs"]]);
  assert.deepEqual([...g.get("uptime-monitor-v2")], [["list", "list_uptime_monitors_v2"], ["get", "get_uptime_monitor_v2"]]);
  assert.deepEqual([...g.get("elevenlabs-branch").keys()], ["list", "merge"]);
  assert.equal(g.size, 4);
});

test("credit-spending and irreversible tools need confirmation", () => {
  assert.ok(risky({ name: "queue_simulation_run" }) && risky({ name: "delete_agent" }));
  assert.ok(!risky({ name: "update_agent" }) && !risky({ name: "list_agents" }));
});

test("boolean literals 0/no consume the value, not a positional", () => {
  assert.deepEqual(parseArgs(["5", "--enabled", "no"], tool), { simulation_id: 5, enabled: false });
  assert.deepEqual(parseArgs(["--enabled", "0", "6"], tool), { simulation_id: 6, enabled: false });
});

test("catalog maps tools to the command you type", async () => {
  const { catalog } = await import("../dist/bluejay.js");
  const t = (name, required = []) => ({ name, description: `Do ${name}. More.`, inputSchema: { required, properties: {} } });
  const c = catalog([t("list_agents"), t("get_agent", ["agent_id"]), t("delete_agent", ["agent_id"]), t("evaluate")]);
  assert.deepEqual(c.map((x) => [x.command, x.required, x.confirms]), [
    ["agent delete", ["agent-id"], true], ["agent get", ["agent-id"], false], ["agent list", [], false], ["evaluate", [], false],
  ]);
});

test("a $ref-only option takes JSON", () => {
  const sched = { name: "create_schedule", inputSchema: { required: ["simulation_id", "schedule"], properties: { simulation_id: { type: "integer" }, schedule: { anyOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }] } } } };
  assert.deepEqual(parseArgs(["7", "--schedule", '{"frequency":"daily","time":"14:00"}'], sched), { simulation_id: 7, schedule: { frequency: "daily", time: "14:00" } });
});

test("schedule shortcuts build the schedule object", async () => {
  const { scheduleFlags, parseDays } = await import("../dist/bluejay.js");
  const sched = (a) => JSON.parse(scheduleFlags(a).at(-1));
  assert.deepEqual(sched(["1", "--daily", "9:00", "--days", "mon-fri"]), { frequency: "daily", time: "09:00", window: { days: ["monday", "tuesday", "wednesday", "thursday", "friday"] } });
  assert.deepEqual(sched(["1", "--every=6h"]), { frequency: "every_n_hours", interval: 6 });
  assert.deepEqual(sched(["1", "--every", "15m"]), { frequency: "every_n_minutes", interval: 15 });
  assert.deepEqual(sched(["1", "--cron", "0 9 * * mon-fri"]), { frequency: "cron", expression: "0 9 * * mon-fri" });
  assert.deepEqual(parseDays("weekends"), ["saturday", "sunday"]);
  assert.deepEqual(parseDays("Mon,wed,fri"), ["monday", "wednesday", "friday"]);
  assert.deepEqual(scheduleFlags(["1", "--enabled", "false"]), ["1", "--enabled", "false"]);
});

test("an @file value is read from the file", async () => {
  const fs = await import("node:fs");
  const f = `${process.env.TMPDIR ?? "/tmp"}/bj-test-${process.pid}.json`;
  fs.writeFileSync(f, '[{"name": "a"}]');
  const t = { name: "create_digital_humans", inputSchema: { required: ["digital_humans"], properties: { digital_humans: { type: "array", items: { $ref: "#/$defs/X" } }, prompt: { type: "string" } } } };
  assert.deepEqual(parseArgs([`@${f}`, "--prompt", `@${f}`], t), { digital_humans: [{ name: "a" }], prompt: '[{"name": "a"}]' });
  assert.deepEqual(parseArgs(["[]", "--prompt", "@nobody"], t).prompt, "@nobody");
  fs.unlinkSync(f);
});

test("renamed run commands group under simulation-run", () => {
  const g = groupTools(["get_simulation_runs", "get_simulation_results", "get_simulation_transcript", "queue_simulation_run"].map((name) => ({ name, inputSchema: {} })));
  assert.deepEqual([...g.get("simulation-run").keys()].sort(), ["list", "queue", "results", "transcript"]);
});
