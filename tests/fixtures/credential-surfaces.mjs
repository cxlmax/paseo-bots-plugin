// The parent creates four encrypted values and forwards only the public links.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { stdin } from "node:process";
import { json } from "node:stream/consumers";
import { unzipSync } from "fflate";
import { createBotPackages } from "../../server/bot-package.ts";
import { credentialTool } from "../../server/credentials.ts";
import { createVault } from "../../server/knowledge-vault.ts";
import { createMemoryStore } from "../../server/memory.ts";
import { extractTurnMemories } from "../../server/memory-extractor.ts";
import { createStore } from "../../server/store.ts";
import { credentialReference } from "../../shared/credentials.ts";

const links = credentialReference.array().length(3).parse(await json(stdin));
assert.deepEqual(links.map(link => link.purpose).sort(), ["database_check", "https_health", "ssh_status"]);
const root = process.argv[2];
const mcp = process.env.PASEO_VAULT_KC_CHECK === "1";
const python = mcp ? join(process.env.CONDA_PREFIX, process.platform === "win32" ? "python.exe" : "bin/python") : "";
const script = mcp ? execFileSync(python, ["-B", "-c", "import scripts.mcp_stdio as s; print(s.__file__)"],
  { encoding: "utf8", windowsHide: true }).trim() : "";
const vault = createVault({ enabled: true, vault: root, python, script, server: "" });
const store = createStore(root);
const bot = await store.get("primary");
const cwd = store.workspace(bot.id);
await mkdir(cwd, { recursive: true });
const memory = createMemoryStore(root, store, vault.backend);
const scope = "project:boundary";
for (const link of links) {
  assert.equal(link.scope, scope);
  await memory.linkCredential(link, 1);
}
await memory.upsert(bot.id, { category: "facts", l2: "Public export demonstration" });
const entries = await memory.listEntries(scope);
const intents = [], timelines = [], reads = [];
let modelCalls = 0;
const signal = AbortSignal.timeout(35000);
for (const link of links) {
  const entry = entries.find(item => item.eventId === "credential:" + link.ref);
  assert.ok(entry);
  assert.equal(entry.history.length, 1);
  if (mcp) {
    const search = await memory.search(scope, { query: link.purpose.replaceAll("_", " ") });
    assert.ok(search.results.some(hit => hit.id === entry.id));
    const detail = await memory.read(scope, { target: entry.id, includeHistory: true });
    assert.deepEqual(JSON.parse(detail.entry.l2), link);
    reads.push({ search, detail });
  }
  const turnId = crypto.randomUUID();
  const assignment = { hostId: "test", botId: bot.id, sessionId: "demo", workspaceId: "fixture",
    turnId, taskId: "task", assignmentId: "assignment", background: false, scope };
  const host = { async review(intent) { intents.push(intent); return { state: "pending" }; } };
  const tool = credentialTool(host, async () => ({ assignment, entries }), signal);
  const input = { action: link.purpose, scope, ref: link.ref };
  const result = await tool.execute(input, { signal });
  assert.deepEqual(result.structuredContent, { state: "pending" });
  const timeline = [
    { type: "user_message", text: "Check this service" },
    { type: "tool_call", name: tool.name, input, result },
    { type: "assistant_message", text: result.text },
  ].map(item => ({ turnId, item }));
  timelines.push(timeline);
  const paseo = {
    agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: timeline }) } }) },
    get providers() { modelCalls++; throw Error("Unexpected model call"); },
  };
  assert.equal(await extractTurnMemories({ paseo, memory, botId: bot.id, agentId: assignment.sessionId,
    workspaceId: assignment.workspaceId, cwd, turnId, reviewChanges: true }), false);
}
delete process.env.PASEO_BOT_TRANSFER_PASSWORD;
const path = join(cwd, "demo.bot");
await createBotPackages({ root, store, memories: memory }).export(bot, { path, include: ["memory"] });
const expanded = Object.entries(unzipSync(await readFile(path))).map(([name, value]) => ({
  name, content: Buffer.from(value).toString("utf8"),
}));
assert.ok(expanded.some(item => item.name === "manifest.json" && item.content.includes("Public export demonstration")));
for (const link of links) assert.ok(!JSON.stringify(expanded).includes(link.ref));
process.stdout.write(JSON.stringify({
  references: entries.length, history: entries.reduce((total, entry) => total + entry.history.length, 0),
  toolCalls: intents.length, modelCalls, exports: expanded.length, mcpReads: reads.length,
  intents, timelines, expanded, reads, entries, prompt: await memory.buildPromptContext(scope),
}));
