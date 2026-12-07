import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../dist/bluejay.js";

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

test("--json merges and explicit false works", () => {
  assert.deepEqual(parseArgs(["--json", '{"simulation_id":7}', "--enabled", "false"], tool), { simulation_id: 7, enabled: false });
  assert.deepEqual(parseArgs(["--digital_human_ids", "[3]", "--simulation-id=1"], tool), { simulation_id: 1, digital_human_ids: [3] });
});
