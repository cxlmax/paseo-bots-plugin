// Run inside the Knowledge Compiler Conda environment. Uses only disposable data.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fetch } from "undici";
import { proxyHttpDispatcher } from "../server/http-proxy.ts";
import { createVault, notePath, scopeRoot } from "../server/knowledge-vault.ts";
import { createMemoryStore } from "../server/memory.ts";
import { createKnowledge } from "../server/knowledge.ts";
import { installDispatchMemory } from "../server/dispatch-memory.ts";
import { createEventTasks } from "../server/event-tasks.ts";
import { extractTurnMemories } from "../server/memory-extractor.ts";
import { skillLibraries } from "../server/skills.ts";
import { createPublisher, signGrant, syncExport, syncRequest, workerReader } from "../server/knowledge-sync.ts";
import { run as migrate } from "../deploy/kc/migrate.mjs";

assert(process.env.CONDA_PREFIX, "Run with conda run -n paseo-kc node tests/kc-replica.mjs");
const python = join(process.env.CONDA_PREFIX, process.platform === "win32" ? "python.exe" : "bin/python");
const syncSecret = randomBytes(32).toString("hex");
const grantSecret = randomBytes(32).toString("hex");
const scope = "project:巡查";
const exec = promisify(execFile);
const cli = async (...args) => JSON.parse((await exec(python, ["-B", "-X", "utf8", ...args], { windowsHide: true })).stdout);

function grant(overrides) {
  const identity = { scope, exp: Math.floor(Date.now() / 1000) + 300, grantVersion: 1, sub: "host/bot/task", ...overrides };
  const payload = Buffer.from(JSON.stringify(identity)).toString("base64url");
  return payload + "." + createHmac("sha256", grantSecret).update(payload).digest("base64url");
}

function memory(id, override) {
  const now = new Date().toISOString();
  return {
    id, uri: "mem://rules/" + id, category: "rules", l0: "古树巡查导出", l1: "巡查图片规则", l2: "导出巡查记录使用 ForestExport。",
    tags: ["巡查"], entities: ["Forest"], importance: 4, pinned: false, source: "user", archived: false,
    revision: 1, createdAt: now, updatedAt: now, accessCount: 0, history: [], ...override,
  };
}

async function disposable(t) {
  const folder = await mkdtemp(join(tmpdir(), "kc-paseo-"));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 3 }));
  return folder;
}

function client() {
  return new Client({ name: "bots-rehearsal", version: "1.0" }, { capabilities: {} });
}

async function invoke(reader, name, args = {}) {
  const result = await reader.callTool({ name, arguments: args });
  assert(!result.isError, "MCP call failed for " + name);
  assert(result.structuredContent);
  return result.structuredContent;
}

test("upstream stdio reads linked Chinese Markdown, checks conformance and graph, and reloads after restart", async t => {
  const root = await disposable(t);
  const folder = join(root, "wiki", "memory");
  await mkdir(folder, { recursive: true });
  await writeFile(join(root, "index.md"), '---\nokf_version: "0.3"\ntitle: Demo\n---\n[巡查](wiki/memory/patrol.md)\n[地图](wiki/memory/map.md)\n');
  await writeFile(join(root, "log.md"), "# Log\n\n## 2026-12-01\n\n- Created demo\n");
  const note = (title, body) => "---\ntitle: " + title + "\ntype: concept\nstatus: stable\n---\n\n" + body;
  await writeFile(join(folder, "map.md"), note("地图定位", "在[巡查](patrol.md)中保存定位。"));
  await writeFile(join(folder, "patrol.md"), note("古树巡查导出", "导出使用 ForestExport。[地图](map.md)"));
  const hits = await cli("-m", "scripts.vault_query", "巡查导出", "--vault", root, "--json");
  assert.equal(hits.results[0].rel_path, "wiki/memory/patrol.md");
  const topology = await cli("-m", "scripts.vault_graph", root, "--json");
  assert(topology.stats.wikiNotes >= 2 && topology.stats.totalEdges >= 1);
  for (let round = 0; round < 2; round++) {
    const reader = client();
    try {
      await reader.connect(new StdioClientTransport({
        command: python, args: ["-B", "-X", "utf8", "-m", "scripts.mcp_stdio"],
        env: { ...process.env, KC_VAULT_PATH: root },
      }));
      assert.equal((await reader.listTools()).tools.length, 5);
      const hits = await invoke(reader, "kc_query_vault", { query: "巡查导出 ForestExport" });
      assert.equal(hits.results[0].rel_path, "wiki/memory/patrol.md");
      const note = await invoke(reader, "kc_read_note", { path: hits.results[0].rel_path });
      assert.match(note.content, /ForestExport/);
      const graph = await invoke(reader, "kc_get_graph_summary");
      assert(graph.node_count >= 2 && graph.edge_count >= 1);
      const lint = await invoke(reader, "kc_lint_vault");
      assert.equal(lint.conformance_errors_count, 0);
      assert.equal(lint.broken_links_count, 0);
    } finally {
      await reader.close();
    }
  }
});

async function replica(t, root) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const request = (url, init) => fetch(url, { ...init, dispatcher: proxyHttpDispatcher(url), redirect: "error" });
  const sync = async (body, status = 200, token = syncSecret) => {
    const response = await request(base + "/sync?scope=" + encodeURIComponent(scope) + "&export=1", {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(response.status, status);
    return response.json();
  };
  async function start() {
    const proc = spawn(python, ["-B", "-X", "utf8", "deploy/kc/replica.py", "--data", root, "--port", String(port)], {
      windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, KC_SYNC_SECRET: syncSecret, KC_GRANT_SECRET: grantSecret },
    });
    const stop = async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = once(proc, "exit");
      proc.kill();
      await exited;
    };
    t.after(stop);
    for (let i = 0; i < 120; i++) {
      assert.equal(proc.exitCode, null, "Replica exited before readiness");
      const status = await request(base + "/healthz").catch(() => undefined);
      if (status?.ok && (await status.json()).ready) return stop;
      await delay(100);
    }
    assert.fail("Replica startup timed out");
  }

  return { base, start, sync, request };
}

test("replica publishes scoped revisions, survives retries and restart, and revokes old grants", async t => {
  const { base, start, sync, request } = await replica(t, await disposable(t));
  const open = async (token = grant()) => {
    const reader = client();
    t.after(() => reader.close());
    await reader.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      fetch: request, requestInit: { headers: { authorization: "Bearer " + token } },
    }));
    return reader;
  };
  const stop = await start();
  await sync(undefined, 401, grant());
  await sync({ scope, seq: 1, opId: "forbidden", changes: [] }, 401, grant());
  await assert.rejects(open(grant({ exp: 1 })));
  await assert.rejects(open(grant({ scope: "primary" })));
  await assert.rejects(open(grant({ scope: "team:private" })));
  await assert.rejects(open(grant({ scope: "personal:owner" })));
  await assert.rejects(open(syncSecret));
  const orig = memory("a");
  const item = entry => ({ id: entry.id, entry });
  const first = { scope, seq: 1, opId: "seed", reset: true, changes: [item(orig), item(memory("b", { archived: true })),
    item(memory("c", { expiresAt: "2022-01-01" }))] };
  await sync(first);
  const reader = await open();
  assert.equal((await reader.listTools()).tools.length, 5);
  const list = () => invoke(reader, "kc_list_notes");
  const record = await list();
  assert.deepEqual(record.entries, [orig]);
  assert.equal(record.notes[0].path, notePath(orig.id));
  assert.equal((await invoke(reader, "kc_lint_vault")).conformance_errors_count, 0);
  assert((await invoke(reader, "kc_get_graph_summary")).node_count >= 1);
  const hits = await invoke(reader, "kc_query_vault", { query: "巡查导出" });
  assert.equal(hits.results[0].rel_path, record.notes[0].path);
  const detail = await invoke(reader, "kc_read_note", { path: record.notes[0].path });
  assert.match(detail.content, /ForestExport/);
  assert.equal(detail.frontmatter["x-paseo-uri"], orig.uri);
  assert.equal((await invoke(reader, "kc_list_notes", { minSeq: 2 })).error, "stale");
  await Promise.all(Array.from({ length: 6 }, async () => assert.deepEqual((await list()).entries, [orig])));
  const other = await open(grant({ scope: "project:other" }));
  assert.deepEqual((await invoke(other, "kc_list_notes")).entries, []);
  assert.equal((await invoke(other, "kc_read_note", { path: record.notes[0].path })).error, "not_found");
  assert.equal((await sync({ ...first, reset: false, opId: "skip", seq: 3 }, 409)).error, "gap");
  assert.equal((await sync({ ...first, changes: [] }, 409)).error, "conflict");
  await sync({ ...first, opId: "bad", seq: 2, changes: [{ id: "other", entry: orig }] }, 400);
  const corrected = { ...orig, l2: "导出使用 ExportV2。", revision: 2 };
  const edit = { scope, opId: "edit", seq: 2, changes: [item(corrected)] };
  await sync(edit);
  await stop();
  await start();
  assert.equal((await sync(edit)).seq, 2);
  assert.deepEqual((await list()).entries, [corrected]);
  const moved = await sync();
  assert.equal(moved.entries.length, 3);
  assert.equal(moved.digest, createHash("sha256").update(JSON.stringify([["a", 2], ["b", 1], ["c", 1]])).digest("hex"));
  await sync({ scope, opId: "archive", seq: 3, changes: [item({ ...corrected, archived: true, revision: 3 })] });
  assert.deepEqual((await list()).entries, []);
  await sync({ scope, opId: "restore", seq: 4, changes: [item({ ...corrected, revision: 4 })] });
  assert.equal((await list()).entries.length, 1);
  await sync({ scope, opId: "forget", seq: 5, changes: [{ id: "a", entry: null }] });
  await sync(edit);
  assert.deepEqual((await list()).entries, []);
  await sync({ scope, opId: "revoke", seq: 6, grantVersion: 2, changes: [] });
  await assert.rejects(list());
  const next = await open(grant({ grantVersion: 2 }));
  assert.equal((await invoke(next, "kc_list_notes")).seq, 6);
  await sync({ ...first, opId: "replay", seq: 10, grantVersion: 2, changes: [item(corrected)] }, 409);
  const replacement = memory("replacement");
  await sync({ ...first, opId: "replace", seq: 10, grantVersion: 2, changes: [item(replacement)] });
  assert.deepEqual((await sync()).entries, [replacement]);
  assert.deepEqual((await sync()).tombstones, [createHash("sha256").update(orig.id).digest("hex")]);
  await sync({ scope, seq: 11, opId: "downgrade", grantVersion: 1, changes: [] }, 409);
});

function setEnv(t, key, value) {
  const old = process.env[key];
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
  process.env[key] = value;
}

test("migration resumes, restores a verified coordinator, and rolls back only unchanged imported records", async t => {
  const root = await disposable(t);
  const { base, start } = await replica(t, join(root, "replica"));
  const stop = await start();
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  const script = (await exec(python, ["-B", "-c", "import scripts.mcp_stdio as s; print(s.__file__)"])).stdout.trim();
  const file = join(root, "staging.json");
  const team = "f667ff0d-37e8-43c2-aa02-5ab617daa956";
  const bot = "966e3da6-75ef-4080-9e94-3bc52d88b53c";
  const privateScope = "personal:demo";
  const config = {
    vault: join(root, "stage"), server: base + "/mcp",
    sources: [
      { id: "personal", kind: "personal", owner: "demo", scope: privateScope, file: "preferences.md" },
      { id: "procedure", kind: "procedure", owner: "demo", scope, file: "rules.md" },
      { id: "repo", kind: "repo", owner: "demo", scope, file: "repo.json" },
      { id: "coding", kind: "coding", owner: "demo", scope, file: "coding.json" },
      { id: "work", kind: "work", owner: "demo", scope: "knowledge:office", file: "absent.json" },
      { id: "bot", kind: "bot", owner: "primary", scope: "primary", file: "memories.json" },
      { id: "old", kind: "legacy", owner: "primary", scope: "primary", file: "assistants.json" },
      { id: "embedded", kind: "legacy", owner: bot, scope: bot, file: "assistants.json" },
      { id: "team", kind: "team", owner: team, scope: "team:" + team, file: "team.json" },
    ],
  };
  const date = "2026-11-10T01:03:04.000Z";
  const history = [{ by: "user", revision: 2, action: "update", at: date, reason: "修改归档格式" }];
  const json = (name, data) => writeFile(join(root, name), JSON.stringify(data));
  const legacy = [{ id: "primary", memories: [{ id: "old", text: "过时内容" }] },
    { id: bot, memories: [{ id: "historical", text: "历史录入", revision: 2, updated: date }] }];
  await json("staging.json", config);
  await writeFile(join(root, "preferences.md"), "个人偏好：用中文回答。");
  await writeFile(join(root, "rules.md"), "古树巡查导出请保留原始图片。");
  await json("repo.json", [{ id: "a", text: "项目位于林业目录。", history, revision: 2, updatedAt: date },
    { id: "b", text: "项目位于林业目录。" }, { id: "excluded", text: "password=fixture-only" }]);
  await json("coding.json", [{ id: "ttl", text: "临时规则", expiresAt: date }]);
  await json("memories.json", [memory("private")]);
  await json("assistants.json", legacy);
  await json("team.json", [memory("team-note", { archived: true, history, revision: 2 })]);
  const preview = await migrate("preview", file);
  assert.equal(preview.totals.new, 7);
  assert.equal(preview.totals.duplicate, 1);
  assert.equal(preview.totals.superseded, 1);
  assert.equal(preview.totals.sensitive, 1);
  assert.equal(preview.sources.find(s => s.id === "work").issue, "missing");
  assert.equal(preview.sources.find(s => s.id === "coding").issue, "unknown_total");
  assert.doesNotMatch(JSON.stringify(preview), /fixture-only|项目位于/);
  await assert.rejects(stat(config.vault), { code: "ENOENT" });
  // The first process exits after writing two records. A new process resumes from durable receipts.
  const runCli = async (...args) => JSON.parse((await exec(process.execPath, [
    "--experimental-strip-types", "deploy/kc/migrate.mjs", "import", file, ...args,
  ], { windowsHide: true })).stdout);
  const partial = await runCli("2");
  assert.equal(partial.totals.imported, 2);
  assert(partial.totals.pending >= 5);
  assert.equal((await runCli()).totals.imported, 5);
  assert.equal((await migrate("import", file)).totals.present, 7);
  assert.deepEqual(JSON.parse(await readFile(join(root, "assistants.json"), "utf8")), legacy);
  await assert.rejects(migrate("cutover", file), /KC_REVIEW/);
  config.acceptedGaps = ["repo", "coding", "work"];
  await json("staging.json", config);
  const reconciliation = await migrate("reconcile", file);
  assert.equal(reconciliation.ready, true);
  assert.equal(reconciliation.counts[scope], 3);
  await assert.rejects(migrate("cutover", file), /KC_PENDING/);
  await migrate("publish", file);
  assert.equal((await migrate("cutover", file)).scopes.length, 5);
  const stage = createVault({ ...config, python, script, enabled: true });
  const initial = await stage.backend.load(scope);
  const project = initial.find(item => item.revision === 2);
  assert.deepEqual(project.history, history);
  assert.equal(project.provenance, "repo/demo/repo/a");
  assert.equal((await stage.backend.load("primary"))[0].id, "private");
  assert.equal((await stage.backend.load("team:" + team))[0].archived, true);
  assert.equal((await stage.backend.load(bot))[0].createdAt, date);
  assert.equal((await stage.backend.load(privateScope)).length, 1);
  assert(!JSON.stringify(initial).includes("个人偏好"));
  const memoryStore = createMemoryStore(root, undefined, stage.backend);
  const added = await memoryStore.upsert(scope, {
    category: "rules", l2: "切换后保存的新规则", importance: 5, pinned: true,
  });
  const id = added.entry.id;
  const path = join(scopeRoot(config.vault, scope), notePath(id));
  await writeFile(path, (await readFile(path, "utf8")).replace("切换后保存的新规则\n", "切换后保存的外部修订\n"));
  await createVault({ ...config, python, script, enabled: true }).applyExternal(scope, id, 1);
  await assert.rejects(stage.applyExternal(scope, id, 1), /MEMORY_CONFLICT/);
  assert.match((await memoryStore.read(scope, { target: id })).entry.l2, /外部修订/);
  const expired = initial.find(item => item.expiresAt);
  await memoryStore.forget(scope, { target: expired.id, revision: 1, permanent: true });
  assert.equal((await migrate("import", file)).totals.forgotten, 1);
  await stage.reset(scope, true);
  await migrate("publish", file);
  await migrate("checkpoint", file);
  const destination = join(root, "replacement");
  assert.equal((await migrate("restore", file, destination)).verified, 5);
  const fresh = createVault({ ...config, vault: destination, script, python, enabled: true });
  const after = await fresh.snapshot(scope);
  assert.equal(after.grantVersion, 2);
  assert.equal(after.ack, after.seq);
  assert.equal(after.tombstones.length, 1);
  const restored = createMemoryStore(root, undefined, fresh.backend);
  assert.match(await restored.buildPromptContext(scope), /切换后保存的新规则/);
  assert.equal((await restored.search(scope, { query: "项目位于" })).results[0].id, project.id);
  assert.deepEqual((await restored.read(scope, { target: project.id, includeHistory: true })).entry.history, history);
  await assert.rejects(restored.read(privateScope, { target: project.id }), /MEMORY_NOT_FOUND/);
  await restored.forget(scope, { target: project.id, revision: 2 });
  await assert.rejects(restored.read(scope, { target: project.id }), /MEMORY_NOT_FOUND/);
  await restored.restore(scope, { id: project.id, revision: 3 });
  await restored.upsert(scope, { id: project.id, revision: 4, category: "facts", mode: "update", l2: "最新审核的保留记录。" });
  const next = join(root, "recovery.json");
  await json("recovery.json", { ...config, vault: destination });
  await migrate("publish", next);
  await assert.rejects(migrate("restore", file, join(root, "stale")), /KC_CONFLICT/);
  const rollback = await migrate("rollback", next);
  assert.equal(rollback.removed, 5);
  assert.deepEqual(rollback.review, [{ scope, id: project.id }]);
  assert.equal((await migrate("rollback", next)).removed, 0);
  const saved = await fresh.backend.load(scope);
  assert.deepEqual(saved.map(item => item.id).sort(), [id, project.id].sort());
  assert.match(saved.find(item => item.id === project.id).l2, /最新审核/);
  assert.match(saved.find(item => item.id === id).l2, /外部修订/);
  await migrate("publish", next);
  const latest = await fresh.snapshot(scope);
  const read = workerReader();
  const grant = signGrant(base, scope, "worker/demo/task", latest.seq, latest.grantVersion);
  let fallbacks = 0;
  const fallback = async () => {
    fallbacks++;
    return fresh.backend.load(scope);
  };
  const result = await read(grant, fallback);
  assert.equal(result.route, "server");
  assert.deepEqual(result.entries.map(entry => entry.id).sort(), [id, project.id].sort());
  await assert.rejects(read({ ...grant, minSeq: latest.seq + 1 }, fallback), /KC_STALE/);
  await assert.rejects(read({ ...grant, token: "invalid" }, fallback), /KC_AUTH/);
  assert.equal(fallbacks, 0);
  await stop();
  assert.equal((await read(grant, fallback)).route, "fallback");
  await start();
  await delay(1250);
  assert.equal((await read(grant, fallback)).route, "server");
  assert.equal(fallbacks, 1);
  assert.equal((await syncExport(base, scope)).tombstones.length, 2);
  assert.equal((await migrate("import", next)).totals.imported, undefined);
  await restored.forget(scope, { target: project.id, revision: 5, permanent: true });
  const replay = await migrate("import", next);
  assert.equal(replay.totals.forgotten, 8);
  assert.equal(replay.totals.imported, undefined);
  assert.deepEqual((await fresh.backend.load(scope)).map(item => item.id), [id]);
});

test("administrative export uses its HTTP proxy and bypasses loopback only with NO_PROXY", async t => {
  const { base, start } = await replica(t, await disposable(t));
  await start();
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  let attempts = 0;
  const proxy = createHttpServer();
  proxy.on("connect", (_request, socket) => {
    attempts++;
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  setEnv(t, "http_proxy", "http://127.0.0.1:" + proxy.address().port);
  setEnv(t, "no_proxy", "test.invalid");
  await assert.rejects(syncExport(base, scope), /KC_PROXY/);
  await assert.rejects(workerReader()(signGrant(base, scope, "test", 0, 1), async () => assert.fail("proxy bypass")), /KC_PROXY/);
  assert.equal(attempts, 2);
  setEnv(t, "no_proxy", "127.0.0.1");
  assert.equal((await syncExport(base, scope)).seq, 0);
  assert.deepEqual((await workerReader()(signGrant(base, scope, "test", 0, 1), async () => assert.fail("unexpected fallback"))).entries, []);
  assert.equal(attempts, 2);
});

test("a slow CONNECT tunnel can complete the authenticated worker handshake", async t => {
  const { base, start } = await replica(t, await disposable(t));
  await start();
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  const proxy = createHttpServer();
  const tunnels = new Set();
  let connections = 0;
  proxy.on("connect", async (request, client, head) => {
    if (request.url !== new URL(base).host) return client.destroy();
    tunnels.add(client);
    if (++connections === 1) await delay(2750);
    if (client.destroyed) return;
    const upstream = connect(Number(new URL(base).port), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => { upstream.destroy(); tunnels.delete(client); });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    for (const client of tunnels) client.destroy();
    proxy.close();
  });
  setEnv(t, "http_proxy", "http://127.0.0.1:" + proxy.address().port);
  setEnv(t, "no_proxy", "test.invalid");
  const token = signGrant(base, scope, "worker", 0, 1);
  const result = await workerReader()(token, async () => assert.fail("unexpected fallback"));
  assert.equal(result.route, "server");
  assert(connections > 0);
});

test("a coordinator, two grants and an independent reader enforce approval, freshness and private boundaries", async t => {
  const root = await disposable(t);
  const { base, start } = await replica(t, join(root, "server"));
  const stop = await start();
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  const script = (await exec(python, ["-B", "-c", "import scripts.mcp_stdio as s; print(s.__file__)"])).stdout.trim();
  const vault = join(root, "vault");
  await mkdir(vault);
  const config = { enabled: true, python, script, vault, server: "" };
  const bots = new Map([["primary", { id: "primary", projectId: "巡查", memoryEnabled: true }],
    ["worker", { id: "worker", projectId: "巡查", memoryEnabled: true, memoryScopes: [scope, "personal:owner"] }]]);
  const store = { get: async id => bots.get(id), update: async (id, patch) => Object.assign(bots.get(id), patch) };
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const service = await createKnowledge(root, store, lifetime.signal);
  assert.equal((await service.status()).route, "legacy");
  assert.equal((await service.handle({ op: "save", config })).route, "local");
  const teamId = randomUUID();
  await service.handle({ op: "grants", id: "team:" + teamId, scopes: [scope, "personal:owner"] });
  await assert.rejects(service.handle({ op: "grants", id: "primary", scopes: ["project:foreign"] }), /KC_DENIED/);
  await service.handle({ op: "grants", id: "primary", scopes: [scope] });
  const details = { teamId, botId: "worker", projectId: "巡查", threadId: randomUUID(), hostId: "peer",
    memoryScopes: [scope, "personal:owner", "project:other"] };
  const rule = await service.memory.upsert(scope, { category: "rules", l2: "古树巡查使用 ForestExport", pinned: true });
  await service.memory.upsert("team:" + teamId, { category: "rules", l2: "Coordinator only", pinned: true });
  await assert.rejects(service.memory.upsert(scope, { category: "rules", l2: "password=sample-secret" }), /KC_SECRET/);
  let reads = 0;
  const ask = query => { reads++; return service.answerMemberQuery({ ...details, query }); };
  const local = await service.worker({ ...details, remote: false }, ask);
  assert.deepEqual(local.names, [scope]);
  const context = await service.prompt("worker", local);
  assert.match(context, /ForestExport/);
  assert.doesNotMatch(context, /Coordinator only/);
  assert(context.length <= 1800);
  await assert.rejects(local.view.read("personal:owner", { target: rule.entry.id }), /KC_DENIED/);
  await assert.rejects(ask({ op: "read", scope: "project:other", minSeq: 0 }), /KC_DENIED/);
  const proposal = await local.submit(scope, { category: "experience", l2: "核实巡查导出的关联资料", reason: "Reviewed issue 7" });
  assert.equal(proposal.status, "pending_review");
  assert.equal((await service.memory.listEntries(scope)).length, 1);
  const queue = await service.memory.listEntries(scope, { includeArchived: true });
  const draft = queue.find(item => item.id === proposal.id);
  assert(draft.archived && draft.tags.includes("review"));
  await service.memory.upsert(scope, { ...draft, revision: draft.revision, tags: [], mode: "update" });
  assert.equal((await service.memory.read(scope, { target: draft.id })).entry.revision, 2);
  await service.handle({ op: "save", config: { ...config, server: base } });
  const status = await service.handle({ op: "sync" });
  assert.equal(status.error, undefined);
  assert.equal(status.pending, 0);
  const grants = await service.issueGrants(details);
  const readerLifetime = new AbortController();
  t.after(() => readerLifetime.abort());
  const reader = await createKnowledge(join(root, "worker"), store, readerLifetime.signal);
  const child = await reader.worker({ ...details, remote: true, grants }, ask);
  const wrong = await reader.worker({ ...details, remote: true, threadId: "other", grants }, ask);
  assert.equal(wrong.names.length, 0);
  for (const other of [{ hostId: "wrong" }, { deliveryId: randomUUID() }]) {
    assert.deepEqual((await reader.worker({ ...details, ...other, remote: true, grants }, ask)).names, []);
  }
  reads = 0;
  const cold = performance.now();
  assert.equal((await child.view.search(scope, { query: "古树" })).results[0].id, rule.entry.id);
  assert.equal((await reader.status()).route, "server");
  assert.equal((await reader.status("worker")).route, "server");
  assert.equal((await reader.status("primary")).route, "legacy");
  const warm = performance.now();
  const concurrent = await Promise.all(Array.from({ length: 4 }, async () => {
    const worker = await reader.worker({ ...details, remote: true, grants }, ask);
    return worker.view.read(scope, { target: rule.entry.id });
  }));
  assert(concurrent.every(row => row.entry.revision === 1));
  assert(concurrent.every(row => row.citation.scope === scope && row.citation.revision === 1 && row.citation.uri === rule.entry.uri));
  assert.equal(reads, 0);
  t.diagnostic("First query " + Math.round(warm - cold) + " ms. Four parallel reads " + Math.round(performance.now() - warm) + " ms. Coordinator lookups 0.");
  assert.deepEqual((await child.view.search(scope, { query: "zzzxxxyyy" })).results, []);
  const stale = await reader.worker({ ...details, remote: true, grants: [{ ...grants[0], minSeq: 9000 }] }, ask);
  await assert.rejects(stale.view.ls(scope), /KC_STALE/);
  const expired = await reader.worker({ ...details, remote: true, grants: [{ ...grants[0], exp: 1 }] }, ask);
  await assert.rejects(expired.view.ls(scope), /KC_AUTH/);
  assert.equal((await reader.status()).error, "KC_AUTH");
  assert.equal(reads, 0);
  await stop();
  const edit = await service.memory.upsert(scope, { ...rule.entry, mode: "update", l2: "更正巡查格式" });
  const outage = await service.handle({ op: "sync" });
  assert.equal(outage.error, "KC_OFFLINE");
  assert.equal(outage.pending, 1);
  assert.equal((await child.view.read(scope, { target: rule.entry.id })).entry.revision, edit.entry.revision);
  assert.equal((await reader.status()).route, "fallback");
  assert.equal(reads, 1);
  lifetime.abort();
  await start();
  const reboot = new AbortController();
  t.after(() => reboot.abort());
  const recovered = await createKnowledge(root, store, reboot.signal);
  assert.equal((await recovered.handle({ op: "sync" })).pending, 0);
  await delay(1300);
  const directAgain = await reader.worker({ ...details, remote: true, grants: await recovered.issueGrants(details) }, ask);
  assert.equal((await directAgain.view.read(scope, { target: rule.entry.id })).entry.revision, 2);
  assert.equal((await reader.status()).route, "server");
  assert.equal((await reader.status()).error, undefined);
  assert.equal(reads, 1);
  await recovered.handle({ op: "grants", id: "team:" + teamId, scopes: [] });
  await assert.rejects(directAgain.view.ls(scope), /KC_DENIED/);
  assert.equal(reads, 1);
});

test("the replica exposes only the approved reference and removes the revoked projection", async t => {
  const root = await disposable(t);
  const { base, start } = await replica(t, join(root, "server"));
  await start();
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  const vault = join(root, "vault");
  await mkdir(vault);
  const script = (await exec(python, ["-B", "-c", "import scripts.mcp_stdio as s; print(s.__file__)"])).stdout.trim();
  const config = { enabled: true, python, script, vault, server: base };
  await writeFile(join(root, "knowledge.json"), JSON.stringify(config));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const service = await createKnowledge(root, {}, controller.signal);
  const link = { scope, ref: randomBytes(16).toString("hex"), purpose: "https_health", state: "active" };
  const sentinel = randomBytes(30).toString("hex");
  await assert.rejects(service.linkCredential({ ...link, value: sentinel }, 1));
  await service.linkCredential(link, 1);
  await service.linkCredential(link, 1);
  assert.equal((await service.handle({ op: "sync" })).pending, 0);
  const reader = workerReader();
  const load = min => reader(signGrant(base, scope, "credential-lab", min, 1), () => assert.fail("unexpected fallback"));
  const response = await load(1);
  assert.equal(response.route, "server");
  assert.equal(response.entries.length, 1);
  const [item] = response.entries;
  assert.deepEqual(JSON.parse(item.l2), link);
  const detail = await service.memory.read(scope, { target: item.id, includeHistory: true });
  assert.equal(detail.entry.l2, item.l2);
  assert.equal(detail.entry.history.length, 1);
  const result = await service.memory.search(scope, { query: "https health" });
  assert.equal(result.results[0].id, item.id);
  const path = join(scopeRoot(vault, scope), notePath(item.id));
  const source = await readFile(path, "utf8");
  await writeFile(path, source.replace("https_health", "ssh_status"));
  await assert.rejects(createVault(config).applyExternal(scope, item.id, 1), /KC_DENIED/);
  await writeFile(path, source);
  await service.linkCredential({ ...link, state: "revoked" }, 2);
  assert.equal((await service.handle({ op: "sync" })).pending, 0);
  assert.deepEqual((await load(2)).entries, []);
  await assert.rejects(stat(path), { code: "ENOENT" });
  for (const encoding of ["utf8", "base64", "base64url", "hex"]) {
    assert.ok(!JSON.stringify([response, detail, result, source]).includes(Buffer.from(sentinel).toString(encoding)));
  }
});

test("standalone project clients recheck access and expose only approved current revisions", async t => {
  const root = await realpath(await disposable(t));
  const directory = join(root, "project");
  const vault = join(root, "vault");
  const file = join(root, "knowledge-clients.json");
  await mkdir(directory);
  await mkdir(vault);
  const script = (await exec(python, ["-B", "-c", "import scripts.mcp_stdio as s; print(s.__file__)"])).stdout.trim();
  const config = { enabled: true, vault, python, script, server: "" };
  await writeFile(join(root, "knowledge.json"), JSON.stringify(config));
  const bot = { id: "primary", projectId: "巡查", memoryEnabled: true, memoryScopes: [scope] };
  const store = { get: async id => id === bot.id ? bot : undefined };
  const binding = randomUUID();
  const policy = { binding, directory, botId: bot.id, scope };
  const allow = { ...policy, allowProposals: true };
  const bind = (...rows) => writeFile(file, JSON.stringify(rows));
  const start = async () => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    return { controller, service: await createKnowledge(root, store, controller.signal) };
  };
  let { controller, service } = await start();
  const search = { tool: "kc_project_search", input: { query: "orchard" } };
  const proposal = { tool: "kc_project_propose", input: {
    category: "rules", title: "Orchard preview", detail: "Check orchard row numbers before export.",
  } };
  const call = (command = search, options = {}) => service.projectClient({ binding, directory, command, ...options });
  const read = ({ id, revision }) => call({ tool: "kc_project_read", input: { id, revision } });
  const denied = { status: "denied" };
  assert.deepEqual(await call(), denied);
  for (const rows of [[allow, allow], [{ ...allow, scope: "personal:owner" }], [{ ...allow, scope: "project:other" }]]) {
    await bind(...rows);
    assert.deepEqual(await call(), denied);
  }
  await bind(policy);
  assert.deepEqual(await call(proposal), denied);
  assert.deepEqual(await call(search, { directory: root }), denied);
  assert.deepEqual(await call(search, { binding: randomUUID() }), denied);
  assert.deepEqual(await call(search, { scope }), denied);
  assert.deepEqual(await call({ ...search, input: { query: "orchard", scope: "personal:owner" } }), denied);
  await bind(allow);
  assert.deepEqual(await call({ ...proposal, input: { ...proposal.input, detail: "password=example-disabled" } }), denied);
  const submit = () => call(proposal);
  for (const result of await Promise.all([submit(), submit()])) assert.deepEqual(result, { status: "pending_review" });
  const list = () => service.memory.listEntries(scope, { includeArchived: true });
  const queue = await list();
  assert.equal(queue.length, 1);
  const [draft] = queue;
  assert.ok(draft.archived && draft.tags.includes("review"));
  assert.deepEqual(await read(draft), denied);
  assert.deepEqual(await call(), { status: "found", scope, results: [] });
  const { entry } = await service.memory.upsert(scope, { ...draft, mode: "update", tags: [] });
  controller.abort();
  assert.deepEqual(await call(), denied);
  ({ controller, service } = await start());
  assert.equal((await call()).results[0].revision, 2);
  assert.deepEqual(await read(draft), { status: "conflict" });
  const detail = await read(entry);
  assert.equal(detail.entry.l2, proposal.input.detail);
  assert.deepEqual(Object.keys(detail.entry).sort(), ["category", "id", "l0", "l1", "l2", "revision", "updatedAt", "uri"]);
  assert.deepEqual(await submit(), { status: "already_reviewed" });
  assert.equal((await list()).length, 1);
  await service.linkCredential({ scope, ref: randomBytes(16).toString("hex"), purpose: "https_health", state: "active" }, 1);
  const link = (await list()).find(item => item.eventId.startsWith("credential:"));
  assert.deepEqual(await read(link), denied);
  assert.deepEqual((await call({ ...search, input: { query: "https health" } })).results, []);
  const expired = await service.memory.upsert(scope, { category: "rules", l2: "Orchard seasons", expiresAt: new Date(1).toISOString() });
  assert.deepEqual(await read(expired.entry), denied);
  assert.equal((await call()).results.length, 1);
  bot.memoryEnabled = false;
  assert.deepEqual(await read(entry), denied);
  bot.memoryEnabled = true;
  bot.archivedAt = new Date().toISOString();
  assert.deepEqual(await call(), denied);
  delete bot.archivedAt;
  bot.memoryScopes = [];
  assert.deepEqual(await call(), denied);
  bot.memoryScopes = [scope];
  const original = service.memory.search;
  service.memory.search = async (...args) => {
    const result = await original(...args);
    await bind();
    return result;
  };
  assert.deepEqual(await call(), denied);
  service.memory.search = original;
  await bind(allow);
  await rename(vault, join(root, "offline"));
  assert.deepEqual(await call(), { status: "offline" });
  await rename(directory, join(root, "old"));
  await symlink(join(root, "old"), directory, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await call(), denied);
});

test("a missing vault or redirected scope fails closed before a read or write", async t => {
  const root = await disposable(t);
  const vault = join(root, "vault");
  const target = join(root, "elsewhere");
  await mkdir(vault);
  const config = { enabled: true, vault, python, script: "", server: "" };
  await writeFile(join(root, "knowledge.json"), JSON.stringify(config));
  const service = await createKnowledge(root, {}, new AbortController().signal);
  await rename(vault, target);
  assert.equal((await service.status()).ready, false);
  await assert.rejects(service.memory.upsert(scope, { category: "rules", l2: "test" }), /KC_CONFIG/);
  await assert.rejects(stat(vault), { code: "ENOENT" });
  await mkdir(join(vault, "scopes"), { recursive: true });
  await symlink(target, scopeRoot(vault, scope), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(service.memory.listEntries(scope), /KC_CONFIG/);
  await assert.rejects(createVault(config).reset(scope), /KC_CONFIG/);
  await assert.rejects(stat(join(target, ".paseo.json")), { code: "ENOENT" });
});

test("timeouts fall back once, simultaneous outages surface, and throttling never triggers a fallback", async t => {
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  let throttle = true;
  const server = createHttpServer((_req, response) => {
    if (throttle) response.writeHead(429).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const read = workerReader();
  const token = signGrant("http://127.0.0.1:" + server.address().port, scope, "worker", 0, 1);
  let calls = 0;
  const fallback = async () => { calls++; return []; };
  await assert.rejects(read(token, fallback), /KC_RATE_LIMIT/);
  assert.equal(calls, 0);
  throttle = false;
  assert.equal((await read(token, fallback)).route, "fallback");
  assert.equal(calls, 1);
  await assert.rejects(read(token, async () => { throw Error("KC_UNAVAILABLE"); }), /KC_UNAVAILABLE/);
});

test("a dropped publication acknowledgement is reconciled after coordinator restart without a second revision", async t => {
  const root = await disposable(t);
  const { base, start } = await replica(t, join(root, "server"));
  await start();
  setEnv(t, "KC_SYNC_SECRET", syncSecret);
  setEnv(t, "KC_GRANT_SECRET", grantSecret);
  const config = { enabled: true, vault: root, python, script: "", server: base };
  const original = createVault(config);
  const store = createMemoryStore(root, undefined, original.backend);
  const value = { category: "rules", mode: "add", l2: "确认后发布" };
  const capture = { eventId: randomUUID() };
  const [first, retry] = await Promise.all([store.upsert(scope, value, "user", capture), store.upsert(scope, value, "user", capture)]);
  assert.equal(first.entry.id, retry.entry.id);
  await assert.rejects(store.upsert(scope, { ...value, l2: "另一个请求" }, "user", capture), /MEMORY_CONFLICT/);
  const [event] = (await original.snapshot(scope)).pending;
  await syncRequest(base, scope, event);
  const recovered = createVault(config);
  const controller = new AbortController();
  t.after(() => controller.abort());
  await createPublisher(recovered, base, controller.signal).flush();
  const local = await recovered.snapshot(scope);
  assert.equal(local.pending.length, 0);
  assert.equal(local.ack, event.seq);
  const remote = await syncExport(base, scope);
  assert.equal(remote.seq, event.seq);
  assert.equal(remote.entries.length, 1);
});

test("a one-shot dispatch authenticates its reverse channel, refreshes scoped grants and drops them after delivery", async t => {
  const root = await disposable(t);
  const config = { enabled: true, vault: root, python, script: "", server: "" };
  await writeFile(join(root, "knowledge.json"), JSON.stringify(config));
  const bot = { projectId: "巡查", memoryEnabled: true, memoryScopes: [scope] };
  const store = { get: async id => ({ id, ...bot }) };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const service = await createKnowledge(root, store, controller.signal);
  const rule = await service.memory.upsert(scope, { category: "rules", l2: "工作交接" });
  const origin = { sourceBotId: "main", botId: "worker", hostId: "peer", teamId: "", threadId: randomUUID(), ...bot };
  const binding = { remote: true, key: randomUUID(), hostId: origin.hostId, threadId: origin.threadId,
    projectId: bot.projectId, grants: await service.issueGrants(origin) };
  const events = createEventTasks(root);
  let exchange;
  const server = { handle(def, handler) { exchange = input => handler(def.input.parse(input)); } };
  const dispatch = installDispatchMemory(server, root, controller.signal, Promise.resolve(events), Promise.resolve(service),
    async () => assert.fail("a worker has no reverse route"));
  const runId = await events.dispatch("worker", "Verify the rule", {}, { title: "demo", memory: binding });
  await events.claim(runId, "demo");
  await events.started(runId);
  const worker = await dispatch.worker(await events.run(runId));
  assert.deepEqual(worker.names, [scope]);
  await assert.rejects(exchange({ key: randomUUID(), runId }), /KC_DENIED/);
  await assert.rejects(worker.view.ls("personal:main"), /KC_DENIED/);
  const reading = worker.view.read(scope, { target: rule.entry.id });
  const key = binding.key;
  let request;
  for (let i = 0; i < 20 && !request; i++) request = (await exchange({ key, runId })).requests[0];
  assert.ok(request);
  const data = await service.answerMemberQuery({ ...origin, query: request.query });
  await exchange({ key, runId, answers: [{ id: request.id, data }], refresh: true, grants: [] });
  assert.equal((await reading).entry.l2, rule.entry.l2);
  assert.deepEqual((await dispatch.worker(await events.run(runId))).names, []);
  bot.memoryEnabled = false;
  await assert.rejects(service.answerMemberQuery({ ...origin, query: request.query }), /KC_DENIED/);
  await events.finish(runId, "completed");
  assert.equal((await events.run(runId)).dispatch.memory, undefined);
  assert.equal((await exchange({ key, runId })).finished, true);
  await assert.rejects(dispatch.worker(await events.run(runId)), /KC_DENIED/);
});

test("isolated capture deduplicates events and stages inferences without a second memory plugin", async t => {
  const root = await disposable(t);
  const vault = createVault({ vault: root, enabled: true, server: "", python, script: "" });
  const store = createMemoryStore(root, undefined, vault.backend);
  let created = 0;
  const run = async (turnId, message, operation) => extractTurnMemories({
    memory: store, reviewChanges: true, cwd: root, workspaceId: "isolated", agentId: "demo", turnId, botId: "primary",
    paseo: {
      providers: { listAvailable: async () => ({ providers: [{ provider: "future", available: true }] }),
        listModels: async () => ({ models: [{ id: "demo" }] }) },
      agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [{ turnId, item: { type: "user_message", text: message } }] }) } }) },
      workspaces: { ref: () => ({ agents: { create: async () => {
        created++;
        return { run: async () => ({ status: "idle" }), archive: async () => {},
          timeline: { refetch: async () => ({ entries: [{ item: { type: "assistant_message",
            text: JSON.stringify({ operations: [operation] }) } }] }) } };
      } } }) },
    },
  });
  const fact = { action: "add", category: "preferences", l0: "中文周报", l2: "每周发送三条中文摘要" };
  await run("one", fact.l2, fact);
  await run("one", fact.l2, fact);
  await run("two", "也许更喜欢表格", { ...fact, uncertain: true, l0: "表格", l2: "可能偏好表格" });
  await run("three", "api_key=example-key-value", fact);
  assert.equal(created, 3);
  const entries = await store.listEntries("primary", { includeArchived: true });
  assert.equal(entries.length, 2);
  assert.equal(entries.filter(item => item.archived).length, 1);
  assert.match(await store.buildPromptContext("primary"), /中文周报/);
  assert.doesNotMatch(await store.buildPromptContext("primary"), /表格/);
  const saved = entries.find(item => !item.archived);
  await store.forget("primary", { target: saved.id, permanent: true, revision: 1 });
  await run("one", fact.l2, fact);
  assert.equal((await store.listEntries("primary")).length, 0);
});

test("one shared Skill can be enabled independently by each project role and exported with assets", async t => {
  const root = await disposable(t);
  const role = (id, projectId) => skillLibraries(root, join(root, "bots", id, "workspace"), { id, projectId });
  const first = role("a", "project-one");
  const second = role("b", "project-one");
  const other = role("c", "project-two");
  const shared = first.library("project");
  await shared.commitWrite({ id: "audit", body: "Review evidence", description: "Audit" }, "user", true);
  await shared.bind(["audit"], true);
  assert.equal((await first.discover())[0].id, "audit");
  assert.deepEqual(await second.discover(), []);
  assert.deepEqual(await other.library("project").list(), []);
  await second.library("project").bind(["audit"], true);
  await shared.bind(["audit"], false);
  await assert.rejects(first.read("audit"), /SKILL_NOT_FOUND/);
  const item = await second.read("audit");
  assert.equal(item.body, "Review evidence");
  const destination = await shared.exportSkill("audit", join(root, "exports"));
  assert.match(await readFile(join(destination, "SKILL.md"), "utf8"), /Review evidence/);
});
