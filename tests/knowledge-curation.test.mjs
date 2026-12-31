import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply, preview } from "../deploy/kc/curate.mjs";
import { createVault, digest } from "../server/knowledge-vault.ts";
import { createKnowledge } from "../server/knowledge.ts";
import { bindIdentity, signGrant } from "../server/knowledge-sync.ts";

async function fixture(t) {
  const vault = await mkdtemp(join(tmpdir(), "kc-curate-"));
  t.after(() => rm(vault, { force: true, recursive: true }));
  return { vault, server: "", enabled: true, python: "", script: "" };
}

function note(id, fields = {}) {
  const at = "2026-11-01T00:00:00.000Z";
  return { id, category: "facts", uri: "mem://facts/" + id, l0: "巡查导出", l1: "导出组件",
    l2: "巡查使用 ForestExport", tags: [], entities: [], pinned: false, importance: 3, source: "user",
    revision: 1, createdAt: at, updatedAt: at, archived: false, history: [], accessCount: 0, ...fields };
}

test("curation keeps source aliases scoped, resumes a batch, and preserves later edits on rollback", async t => {
  const config = await fixture(t);
  const store = createVault(config);
  const scope = "project:forest";
  const first = [note("a"), note("b"), note("old", { l2: "旧导出方案" }),
    note("expired", { expiresAt: "2026-11-02T00:00:00Z" }), note("held", { l2: "Unconfirmed" })];
  await store.backend.save(scope, first);
  await store.backend.save("project:other", [note("a")]);
  const request = first.map(entry => ({ scope, id: entry.id, revision: 1, content: digest(entry.l2),
    disposition: entry.id === "old" ? "history" : entry.id === "held" ? "review" : "reference", reason: "fixture" }));
  const batch = await preview(config.vault, request, "2026-12-20T10:00:00Z");
  assert.equal(batch.rows.find(row => row.id === "b").sameAs, "a");
  assert.equal(batch.rows.find(row => row.id === "expired").status, "expired");
  assert.equal(batch.rows.find(row => row.scope === "project:other").status, "unreviewed");
  assert.equal((await store.snapshot(scope)).seq, 1);
  assert.equal((await apply(config, batch)).applied, 4);
  assert.deepEqual(await apply(config, batch), { applied: 0, unchanged: 4, conflicts: [] });
  const entries = await store.backend.load(scope);
  assert(entries.find(e => e.id === "held").tags.includes("review"));
  assert(entries.find(e => e.id === "old").archived);
  const current = entries.find(e => e.id === "a");
  current.l2 = "Independent change";
  current.revision++;
  await store.backend.save(scope, [...entries, note("new")]);
  const undone = await apply(config, batch, true);
  assert.equal(undone.applied, 3);
  assert.deepEqual(undone.conflicts, [{ scope, id: "a" }]);
  assert.equal((await apply(config, batch, true)).applied, 0);
  const final = await store.backend.load(scope);
  assert.equal(final.length, 6);
  assert.equal(final.find(e => e.id === "a").l2, "Independent change");
  assert(final.every(e => !e.archived));
  assert.deepEqual((await store.snapshot(scope)).tombstones, []);
  await assert.rejects(preview(config.vault, [{ ...request[0], reason: "password=synthetic" }]), /KC_REVIEW/);
});

test("only an unbound primary can use registered projects, and workers still need an exact project", async t => {
  const config = await fixture(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  await writeFile(join(config.vault, "knowledge.json"), JSON.stringify(config));
  const directory = { "project:a": "巡查", "project:b": "Calendar" };
  await writeFile(join(config.vault, "knowledge-projects.json"), JSON.stringify(directory));
  const profiles = { primary: { memoryEnabled: true }, worker: { projectId: "a", memoryEnabled: true } };
  const service = await createKnowledge(config.vault, {
    get: async id => profiles[id], update: async (id, patch) => Object.assign(profiles[id], patch),
  }, stop.signal);
  const scopes = [...Object.keys(directory), "personal:owner"];
  await service.handle({ op: "grants", id: "primary", scopes });
  assert.match(await service.prompt("primary"), /project:a \(巡查\)/);
  await assert.rejects(service.handle({ op: "grants", id: "worker", scopes }), /KC_DENIED/);
  await assert.rejects(service.owner("primary", "project:other"), /KC_DENIED/);
  const member = { sourceBotId: "primary", projectId: "a", memoryScopes: scopes };
  assert.deepEqual(await service.authorized(member), ["project:a"]);
  profiles.primary.projectId = "b";
  assert.deepEqual(await service.authorized(member), []);
});

test("a protected coordinator identity is bound to its server and local vault", () => {
  const server = "https://example.invalid";
  const credential = { server, sync: "s".repeat(40), grant: "g".repeat(40), vault: tmpdir() };
  const issue = (url, vault) => signGrant(url, "project:a", "member", 1, 1, bindIdentity(credential, vault));
  assert(issue(server, tmpdir()).token);
  assert.throws(() => issue("https://other.invalid", tmpdir()), /KC_AUTH/);
  assert.throws(() => issue(server, join(tmpdir(), "other")), /KC_AUTH/);
});
