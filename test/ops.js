import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const cid = randomUUID();
const at = new Date().toISOString();
const response = await fetch("http://127.0.0.1:8000/api/checkout", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Correlation-ID": cid },
  body: "{}",
});
assert.equal(response.status, 401);
assert.equal(response.headers.get("X-Correlation-ID"), cid);
await delay(500);
const messages = [
  { method: "initialize", params: { protocolVersion: "2024-11-05" } },
  { method: "tools/list" },
  {
    method: "tools/call",
    params: { name: "diagnose_checkout", arguments: { at } },
  },
]
  .map((m, id) => JSON.stringify({ jsonrpc: "2.0", id, ...m }))
  .join("\n");
const child = spawnSync(process.execPath, ["src/mcp.js"], {
  input: messages + "\n",
  encoding: "utf8",
  timeout: 30000,
});
assert.equal(child.status, 0, child.stderr);
const results = child.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.equal(results[1].result.tools[0].name, "diagnose_checkout");
const evidence = JSON.parse(results[2].result.content[0].text);
assert.ok(Number(evidence.metrics["/api/checkout 401"]) >= 1);
assert.ok(evidence.examples.some((row) => row.correlation_id === cid));
console.log(evidence.minute, evidence.summary, "Matched request", cid);
