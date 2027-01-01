// Launched only by TestPluginHealth over a pair of private, inherited pipes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { unzipSync } from "fflate";
import { createBotPackages } from "../../server/bot-package.ts";
import { credentialTool } from "../../server/credentials.ts";
import { createVault } from "../../server/knowledge-vault.ts";
import { createMemoryStore } from "../../server/memory.ts";
import { extractTurnMemories } from "../../server/memory-extractor.ts";
import { createStore } from "../../server/store.ts";

const root = process.argv[2];
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const { binding, ref } = await read();
const signal = AbortSignal.timeout(20000);
const host = {
  async review(intent) {
    send(intent);
    const grant = await read();
    return { state: "approved", ...grant, async execute() {
      send({ execute: grant.requestId });
      return read();
    } };
  },
};

const store = createStore(root);
const bot = await store.get("primary");
const cwd = store.workspace(bot.id);
await mkdir(cwd, { recursive: true });
const mcp = process.env.PASEO_VAULT_KC_CHECK === "1";
const python = mcp ? join(process.env.CONDA_PREFIX, process.platform === "win32" ? "python.exe" : "bin/python") : "";
const script = mcp ? execFileSync(python, ["-B", "-c", "import scripts.mcp_stdio as s; print(s.__file__)"],
  { encoding: "utf8", windowsHide: true }).trim() : "";
const vault = createVault({ enabled: true, vault: root, python, script, server: "" });
const memory = createMemoryStore(root, store, vault.backend);
const scope = binding.scope;
async function commit(expected, state) {
  const { link, sequence } = await read();
  assert.equal(sequence, expected);
  assert.deepEqual(link, { ref, scope, purpose: "https_health", state });
  await memory.linkCredential(link, sequence);
  send({ committed: sequence });
}
await commit(1, "active");
await commit(1, "active");
const active = await memory.listEntries(scope);
assert.equal(active.length, 1);
assert.equal(active[0].history.length, 1);
if (mcp) {
  const hit = await memory.search(scope, { query: "https health" });
  assert.equal(hit.results[0].id, active[0].id);
  const detail = await memory.read(scope, { target: active[0].id });
  assert.equal(JSON.parse(detail.entry.l2).ref, ref);
}
await memory.upsert(bot.id, { category: "facts", l2: "demo memory" });
const tool = credentialTool(host, async () => ({ assignment: binding, entries: await memory.listEntries(scope) }), signal);
const input = { action: "https_health", ref, scope };
const result = await tool.execute(input, { signal });
assert.deepEqual(result.structuredContent, { state: "complete", code: 200 });
await commit(2, "revoked");
assert.deepEqual((await tool.execute({ scope, action: "list" }, { signal })).structuredContent.references, []);
assert.equal((await tool.execute(input, { signal })).structuredContent.state, "denied");
assert.equal((await vault.snapshot(scope)).seq, 2);
if (mcp) {
  assert.deepEqual((await memory.search(scope, { query: "https health" })).results, []);
  await assert.rejects(memory.read(scope, { target: active[0].id }), /MEMORY_NOT_FOUND/);
}
const turnId = binding.turnId;
const timeline = [
  { type: "user_message", text: "Check the project service" },
  { type: "tool_call", name: tool.name, input, result },
  { type: "assistant_message", text: result.text },
].map(item => ({ turnId, item }));
let extractionCalls = 0;
const paseo = {
  agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: timeline }) } }) },
  get providers() { extractionCalls++; throw Error("Unexpected model request"); },
};
assert.equal(await extractTurnMemories({
  paseo, memory, botId: bot.id, agentId: binding.sessionId, workspaceId: binding.workspaceId,
  cwd, turnId, reviewChanges: true,
}), false);
delete process.env.PASEO_BOT_TRANSFER_PASSWORD;
const path = join(cwd, "review.bot");
await createBotPackages({ root, store, memories: memory }).export(bot, { path, include: ["memory"] });
const manifest = Buffer.from(unzipSync(await readFile(path))["manifest.json"]).toString();
assert.ok(!manifest.includes(ref));
send({ status: result.structuredContent.code, mcp, extractionCalls, manifest, timeline });
