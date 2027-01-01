import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { test } from "node:test";
import { unzipSync } from "fflate";
import { z } from "zod";
import { credentialHost, credentialSettings, credentialTool } from "../server/credentials.ts";
import { createEventTasks, EVENT_RUN_KEY } from "../server/event-tasks.ts";
import { DELEGATION_BOT_KEY, DELEGATION_TASK_KEY } from "../shared/delegation.ts";
import { createBotPackages } from "../server/bot-package.ts";
import { createVault, scopeRoot } from "../server/knowledge-vault.ts";
import { createMemoryStore } from "../server/memory.ts";
import { createStore } from "../server/store.ts";
import { credentialInput, credentialsRpc } from "../shared/credentials.ts";

const scope = "project:巡查";
const ref = randomBytes(16).toString("hex");
const link = { scope, ref, purpose: "https_health", state: "active" };
const check = { scope, ref, action: link.purpose };
const record = { eventId: "credential:" + ref, l2: JSON.stringify(link), revision: 1 };
const marker = randomBytes(32).toString("hex");

async function temp(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-credential-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function assertClean(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  for (const encoding of ["utf8", "base64", "base64url", "hex", "utf16le"]) {
    const needle = encoding === "utf16le" ? Buffer.from(marker, encoding) : Buffer.from(Buffer.from(marker).toString(encoding));
    assert.ok(!bytes.includes(needle), "unexpected synthetic marker");
  }
}

test("only the host can publish a sequenced project link, and revocation survives restart", async t => {
  const root = await temp(t);
  const config = { enabled: true, vault: root, python: "", script: "", server: "" };
  const store = () => createMemoryStore(root, undefined, createVault(config).backend);
  const memory = store();
  await assert.rejects(memory.linkCredential({ ...link, account: marker }, 1));
  await assert.rejects(memory.linkCredential({ ...link, scope: "personal:owner" }, 1));
  await assert.rejects(memory.linkCredential(link, 2), /MEMORY_CONFLICT/);
  await Promise.all([memory.linkCredential(link, 1), memory.linkCredential(link, 1)]);
  const entries = await memory.listEntries(scope);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.deepEqual(JSON.parse(entry.l2), link);
  assert.deepEqual(await memory.extractionContext(scope, "https health"), []);
  await assert.rejects(memory.upsert(scope, { id: entry.id, category: "facts", l2: marker, revision: 1 }), /KC_DENIED/);
  await assert.rejects(memory.forget(scope, { target: entry.id, permanent: true, revision: 1 }), /KC_DENIED/);
  await assert.rejects(memory.importEntries(scope, []), /KC_DENIED/);
  await assert.rejects(memory.importEntries(scope, [{ ...entry, eventId: undefined, revision: 2 }]), /KC_DENIED/);
  await assert.rejects(memory.linkCredential({ ...link, state: "paused" }, 1), /MEMORY_CONFLICT/);
  await assert.rejects(memory.linkCredential({ ...link, purpose: "ssh_status" }, 2), /MEMORY_CONFLICT/);
  await memory.linkCredential({ ...link, state: "paused" }, 2);
  await store().linkCredential({ ...link, state: "revoked" }, 3);
  const restored = store();
  await restored.linkCredential({ ...link, state: "revoked" }, 3);
  await assert.rejects(restored.linkCredential(link, 4), /MEMORY_CONFLICT/);
  await assert.rejects(restored.restore(scope, { id: entry.id, revision: 3 }), /KC_DENIED/);
  assert.deepEqual(await restored.listEntries(scope), []);
  const snapshot = await createVault(config).snapshot(scope);
  assert.equal(snapshot.seq, 3);
  assert.equal(snapshot.entries[0].history.length, 3);
  assertClean(snapshot);
  assert.deepEqual(await readdir(join(scopeRoot(root, scope), "wiki", "memory")), []);
});

test("credential tool input stays flat and rejects values, targets, forged authority and unsupported actions", () => {
  const schema = z.toJSONSchema(credentialInput, { io: "input" });
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  for (const name of ["anyOf", "oneOf", "allOf"]) assert.ok(!(name in schema));
  for (const invalid of [
    { ...check, scope: "personal:owner" }, { ...check, ref: "0".repeat(32) }, { ...check, ref: marker },
    { ...check, action: "list" }, { ...check, action: "reveal" }, { scope, action: "revoke" },
    ...["taskId", "owner", "target", "url", "approved", "token", "command", "sql", "payload"].map(key => ({ ...check, [key]: marker })),
  ]) assert.equal(credentialInput.safeParse(invalid).success, false);
  assert.equal(credentialHost({ credentialVault: { version: 1 } }), undefined);
  assert.equal(credentialHost({ credentialVault: { version: 2, review() {}, panel() {} } }), undefined);
});

test("owner status and controls discard unexpected data and redact locked or denied scopes", async () => {
  const status = { id: "primary", action: "status" };
  const signal = new AbortController().signal;
  const call = (reply, control = status) => credentialSettings({ panel: async () => reply }, control, [scope], signal);
  assert.equal((await credentialSettings(undefined, status, [], signal)).state, "unsupported");
  const ready = { state: "ready", actions: ["view", "rotate", "revoke"], references: [link], scopes: [scope] };
  assert.deepEqual((await call(ready)).references, [link]);
  const locked = await call({ ...ready, state: "locked", actions: ["unlock", "view"] });
  assert.deepEqual(locked.actions, ["unlock"]);
  assert.deepEqual(locked.references, []);
  assert.equal((await call({ ...ready, raw: marker })).state, "failed");
  assert.equal((await call({ ...ready, references: [{ ...link, scope: "project:other" }] })).state, "denied");
  assert.equal((await call(ready, { ...status, action: "view", ref, scope: "project:other" })).state, "denied");
  assert.equal(credentialsRpc.input.safeParse({ ...status, action: "view", ref, scope, value: marker }).success, false);
  assert.equal(credentialsRpc.input.safeParse({ ...status, action: "view" }).success, false);
});

test("recheck task and projection after approval and consume the native executor only once", async () => {
  const signal = new AbortController().signal;
  const task = { hostId: "host", botId: "bot", sessionId: "agent", workspaceId: "lab", turnId: "turn",
    taskId: "task", assignmentId: "delivery", scope, background: true };
  let assignment = task;
  let entry = record;
  let calls = 0;
  let duringReview = () => {};
  const execute = async () => { calls++; return { state: "complete", code: 200 }; };
  const approve = intent => ({ requestId: intent.requestId, state: "approved", expiresAt: Date.now() + 30000, execute });
  let decision = approve;
  const tool = credentialTool({ review: async intent => {
    assert.ok(Object.isFrozen(intent));
    duringReview();
    return decision(intent);
  } }, async () => ({ assignment, entries: [entry] }), signal);
  const run = async (input = check, cancellation = signal) => {
    const result = await tool.execute(input, { signal: cancellation });
    assertClean(result);
    return result.structuredContent?.state ?? result.text;
  };
  for (const key of Object.keys(task)) {
    duringReview = () => { assignment = { ...task, [key]: "changed" }; };
    assert.equal(await run(), "denied");
    assignment = task;
  }
  duringReview = () => { entry = { ...record, revision: 2 }; };
  assert.equal(await run(), "denied");
  entry = record;
  const stop = new AbortController();
  duringReview = () => stop.abort();
  assert.equal(await run(check, stop.signal), "cancelled");
  duringReview = () => {};
  assert.equal(await run({ ...check, action: "ssh_status" }), "denied");
  assert.equal(await run({ ...check, action: "revoke" }), "denied");
  for (const bad of [{ expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 700000 }, { requestId: "different" }]) {
    decision = intent => ({ ...approve(intent), ...bad });
    assert.equal(await run(), "denied");
  }
  for (const state of ["pending", "locked", "offline", "denied", "proxy_error"]) {
    decision = () => ({ state });
    assert.equal(await run(), state);
  }
  assert.equal(await run({ scope, action: "add" }), "proxy_error");
  decision = () => { throw Error(marker); };
  assert.equal(await run(), "CREDENTIAL_DENIED");
  decision = intent => ({ ...approve(intent), execute: async () => ({ state: "complete", code: 200, body: marker }) });
  assert.equal(await run(), "CREDENTIAL_DENIED");
  assert.equal(calls, 0);
  decision = approve;
  assert.deepEqual((await Promise.all([run(), run()])).sort(), ["complete", "denied"]);
  assert.equal(calls, 1);
});

test("Paseo open hook scopes credentials to the verified Bot in foreground and background", async t => {
  const dir = await temp(t);
  const previous = process.env.PASEO_HOME;
  const password = process.env.PASEO_BOT_TRANSFER_PASSWORD;
  process.env.PASEO_HOME = dir;
  delete process.env.PASEO_BOT_TRANSFER_PASSWORD;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    if (password !== undefined) process.env.PASEO_BOT_TRANSFER_PASSWORD = password;
  });
  const root = join(dir, "plugin-data", "personal-assistants");
  const store = createStore(root);
  await store.list();
  const agentId = randomUUID();
  const workspaceId = randomUUID();
  await store.bind("primary", agentId, true, workspaceId);
  const bot = await store.update("primary", { projectId: "巡查", memoryScopes: [scope] });
  const cwd = store.workspace(bot.id);
  const vault = join(dir, "vault");
  await mkdir(vault);
  await mkdir(cwd, { recursive: true });
  const config = { vault, enabled: true, server: "", python: "", script: "" };
  await writeFile(join(root, "knowledge.json"), JSON.stringify(config));
  const repo = new URL("../", import.meta.url).href;
  const schedule = { target: { type: "new-agent", config: { cwd: join(root, "bots") } },
    runs: [{ id: randomUUID(), agentId: randomUUID(), workspaceId, status: "running" }] };
  const loader = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "./server/schedules") {
      const source = `export * from "${repo}server/schedules.ts";
        export const localDaemon = () => work => work({
          scheduleList: async () => ({ schedules: [] }),
          scheduleInspect: async ({ id }) => ({ schedule: id === "scheduled" ? ${JSON.stringify(schedule)} : null }),
        });`;
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    return next(context.parentURL?.startsWith(repo) && !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier, context);
  } });
  const { default: contribute } = await import("../index.server.ts").finally(() => loader.deregister());
  const hooks = new Map();
  const handlers = new Map();
  let push;
  let calls = 0;
  const seen = [];
  const adapter = {
    version: 1, subscribe(commit) { push = commit; },
    async panel(input, scopes) { return { state: "ready", scopes, references: [link], actions: ["lock"] }; },
    async review(intent) {
      seen.push(intent);
      if (intent.action !== "https_health") return { state: "pending" };
      return { state: "approved", requestId: intent.requestId, expiresAt: Date.now() + 30000,
        execute: async () => { calls++; return { state: "complete", code: 204 }; } };
    },
  };
  function install(credentialVault) {
    return contribute({ credentialVault,
      registerSettings: () => ({ read: async () => ({ status: "ready", values: {} }) }),
      addHook: (name, hook) => hooks.set(name, hook),
      handle: ({ name }, handler) => handlers.set(name, handler),
    });
  }
  let actual;
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: actual }) }) },
    hosts: { list: async () => ({ self: { serverId: "lab" } }) } };
  async function open(provider, background, overrides = {}) {
    const request = { agentId, cwd, workspaceId, provider, reason: "create", purpose: "interactive",
      labels: {}, metadata: { "personal-assistants.bot-id": bot.id }, tools: [], background, ...overrides };
    actual = { ...request, id: request.agentId, activeTurn: { turnId: randomUUID() } };
    await hooks.get("agent.open.before")({ request }, { paseo });
    return request.tools.find(tool => tool.name === "bot_credentials");
  }
  const stop = install(undefined);
  assert.equal(await open("codex", false), undefined);
  assert.equal((await handlers.get("credentials")({ id: bot.id, action: "status" }, { paseo })).state, "unsupported");
  await stop();
  t.after(install(adapter));
  assert.equal(await push({ ...link, secret: marker }, 1), false);
  assert.equal(await push(link, 1), true);
  assert.equal(await push(link, 1), true);
  const signal = new AbortController().signal;
  for (const [provider, background] of [["claude", false], ["future-provider", true]]) {
    const tool = await open(provider, background);
    const run = input => tool.execute(input, { signal, agent: actual, paseo });
    assert.deepEqual((await run({ scope, action: "list" })).structuredContent, { references: [link] });
    assert.equal((await run({ ...check, scope: "project:other" })).isError, true);
    assert.deepEqual((await run(check)).structuredContent, { state: "complete", code: 204 });
    assert.equal(seen.at(-1).background, background);
    assert.equal(seen.at(-1).turnId, actual.activeTurn.turnId);
    assert.equal((await run({ scope, action: "add" })).structuredContent.state, "pending");
    assert.equal((await run({ ...check, action: "revoke" })).structuredContent.state, "pending");
    actual.activeTurn = null;
    assert.equal((await run(check)).isError, true);
  }
  assert.equal(calls, 2);
  const events = createEventTasks(root);
  const configAgent = { provider: "claude", model: "demo", modeId: "read" };
  await events.change(bot.id, { action: "create_event_task", task: {
    trigger: { source: "paseo", event: "turn_finished" }, agent: configAgent, prompt: "Check the test service",
  } });
  await events.local(bot.id, agentId, "trigger");
  const [event] = await events.pending();
  const threadId = randomUUID();
  const dispatch = await events.dispatch(bot.id, "Health check", configAgent, { title: "Health", memory: {
    key: randomUUID(), threadId, projectId: "巡查", sourceBotId: bot.id, hostId: "lab", remote: false,
  } });
  for (const [id, task] of [[event.id, event.taskId], [dispatch, threadId]]) {
    await events.claim(id, agentId);
    const tool = await open("claude", true, { agentId: id, metadata: { [EVENT_RUN_KEY]: id } });
    const run = () => tool.execute(check, { signal, agent: actual, paseo });
    assert.equal((await run()).isError, true);
    await events.started(id);
    assert.equal((await run()).structuredContent.state, "complete");
    assert.equal(seen.at(-1).taskId, task);
    assert.equal(seen.at(-1).assignmentId, id);
    await events.finish(id, "completed");
    assert.equal((await run()).isError, true);
  }

  const child = randomUUID();
  const taskId = randomUUID();
  const file = join(root, "delegations", taskId + ".json");
  await mkdir(join(root, "delegations"), { recursive: true });
  const delivery = { taskId, agentId: child, botId: bot.id, messageId: randomUUID(), phase: "running",
    cwd, workspaceId, source: { agentId, serverId: "lab" }, sourceBotId: bot.id, projectId: "巡查", memoryScopes: [scope] };
  await writeFile(file, JSON.stringify(delivery));
  const delegated = await open("future-provider", false, { agentId: child, labels: { "paseo.parent-agent-id": agentId },
    metadata: { [DELEGATION_BOT_KEY]: bot.id, [DELEGATION_TASK_KEY]: taskId } });
  assert.equal((await delegated.execute(check, { signal, agent: actual, paseo })).structuredContent.state, "complete");
  assert.equal(seen.at(-1).assignmentId, delivery.messageId);
  await writeFile(file, JSON.stringify({ ...delivery, phase: "canceled" }));
  assert.equal((await delegated.execute(check, { signal, agent: actual, paseo })).isError, true);
  assert.equal(calls, 5);

  await store.setSchedule(bot.id, "scheduled", true);
  const [run] = schedule.runs;
  const scheduled = await open("claude", true, { agentId: run.agentId, cwd: schedule.target.config.cwd, metadata: {},
    labels: { "paseo.schedule-id": "scheduled", "paseo.schedule-run": run.id } });
  assert.equal((await scheduled.execute(check, { signal, agent: actual, paseo })).structuredContent.state, "complete");
  assert.equal(seen.at(-1).assignmentId, run.id);
  assert.equal(seen.at(-1).taskId, "scheduled");
  actual.labels = { ...actual.labels, "paseo.schedule-run": randomUUID() };
  assert.equal((await scheduled.execute(check, { signal, agent: actual, paseo })).isError, true);
  const forged = await open("claude", true, { agentId: randomUUID(), cwd: schedule.target.config.cwd, metadata: {},
    labels: { "paseo.schedule-id": "scheduled", "paseo.schedule-run": run.id } });
  assert.equal((await forged.execute(check, { signal, agent: actual, paseo })).isError, true);
  assert.equal(calls, 6);
  assertClean(seen);
  const memories = createMemoryStore(root, store, createVault(config).backend);
  const packages = createBotPackages({ root, store, memories });
  const path = join(dir, "export.bot");
  await packages.export(bot, { path, include: ["memory"] });
  const archive = unzipSync(await readFile(path));
  assertClean(archive["manifest.json"]);
  assert.deepEqual(JSON.parse(Buffer.from(archive["manifest.json"])).memory, []);
  for (const file of await readdir(vault, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assertClean(await readFile(join(file.parentPath, file.name)));
  }
});
