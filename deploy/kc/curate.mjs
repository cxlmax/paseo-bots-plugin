// Offline curation. Preview reads committed journals only, including on a live
// coordinator. Applying a reviewed batch requires exclusive use of the vault.
import { lstat, mkdir, rmdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { memory, memoryCategory } from "../../shared/bots.ts";
import { readJson, writeJson } from "../../server/json-file.ts";
import { checkVault, createVault, digest, sensitive } from "../../server/knowledge-vault.ts";

const fingerprint = entry => digest(JSON.stringify(memory.parse(entry)));
const decisionSchema = z.strictObject({
  scope: z.string().min(1), id: z.string().min(1), revision: z.number().int().positive(),
  content: z.string().regex(/^[a-f0-9]{64}$/),
  disposition: z.enum(["reference", "current", "review", "history", "evidence", "temporary"]),
  reason: z.string().min(1).max(120),
  category: memoryCategory.optional(),
  title: memory.shape.l0.optional(), summary: memory.shape.l1.optional(),
  sourceIds: z.array(z.string().max(160)).default([]),
});
const identity = (scope, id) => JSON.stringify([scope, id]);
const normalized = text => text.replace(/\r\n?/g, "\n").trim();
const active = (entry, now) => !entry.archived && (!entry.expiresAt || Date.parse(entry.expiresAt) > now);
const editFields = ["archived", "pinned", "category", "importance", "tags", "l0", "l1"];
const fields = entry => Object.fromEntries(editFields.map(key => [key, entry[key]]));

async function journals(vault) {
  await checkVault(vault);
  const dirs = await readdir(join(vault, "scopes"), { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const states = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(dir.name)) continue;
    const file = join(vault, "scopes", dir.name, ".paseo.json");
    const info = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) continue;
    if (!info.isFile()) throw Error("KC_CONFIG");
    const state = await readJson(file, null);
    if (!state) continue;
    if (digest(state.scope) !== dir.name) throw Error("KC_CONFIG");
    await checkVault(vault, state.scope);
    states.push({ scope: state.scope, seq: state.seq, entries: memory.array().parse(state.entries) });
  }
  return states;
}

function revised(before, values, reason, at) {
  const revision = before.revision + 1;
  const action = before.archived === values.archived ? "update" : values.archived ? "forget" : "restore";
  const history = [...before.history, { revision, action, by: "system", at, reason, previousL0: before.l0 }];
  return memory.parse({ ...before, ...values, revision, updatedAt: at, history });
}

function equivalent(entry) {
  return digest(JSON.stringify([normalized(entry.l2), entry.category, entry.expiresAt,
    entry.pinned, entry.importance, entry.l0, entry.l1, entry.tags, entry.entities]));
}

export async function preview(vault, decisions = [], at = new Date().toISOString()) {
  const now = Date.parse(at);
  if (!Number.isFinite(now)) throw Error("KC_CONFIG");
  const requests = new Map();
  for (const item of decisionSchema.array().parse(decisions)) {
    const key = identity(item.scope, item.id);
    if (requests.has(key) || sensitive(JSON.stringify(item))) throw Error("KC_REVIEW");
    requests.set(key, item);
  }
  const rows = [], changes = [], projects = [];
  for (const { scope, entries, seq } of await journals(vault)) {
    const canonical = new Map();
    const index = [];
    for (const entry of entries) {
      const key = identity(scope, entry.id);
      const request = requests.get(key);
      requests.delete(key);
      const row = { scope, id: entry.id, seq, revision: entry.revision, digest: fingerprint(entry),
        sourceIds: request?.sourceIds ?? [], source: entry.provenance ?? entry.source, at: entry.createdAt };
      rows.push(row);
      if (!active(entry, now)) {
        row.status = entry.archived ? (entry.tags.includes("review") ? "review" : "archived") : "expired";
        continue;
      }
      if (request && (request.revision !== entry.revision || request.content !== digest(entry.l2))) {
        row.status = "conflict";
        continue;
      }
      if (sensitive(JSON.stringify(entry))) {
        row.status = "restricted";
        continue;
      }
      const prior = entry.history.at(-1);
      const reviewed = prior?.by === "system" && prior.revision === entry.revision &&
        /^KC (current|reference): /.exec(prior.reason ?? "");
      const status = request?.disposition ?? (reviewed ? reviewed[1] : "unreviewed");
      const signature = JSON.stringify([equivalent(entry), status, request?.category, request?.title, request?.summary]);
      const duplicate = canonical.get(signature);
      row.status = status;
      row.reason = request?.reason;
      if (duplicate) row.sameAs = duplicate;
      if (!request) {
        canonical.set(signature, duplicate ?? entry.id);
        continue;
      }
      const next = fields(entry);
      if (duplicate && ["reference", "current"].includes(status)) row.status = "duplicate";
      if (["history", "evidence", "review", "temporary", "duplicate"].includes(row.status)) {
        next.archived = true;
        next.pinned = false;
      } else {
        next.category = request.category ?? entry.category;
        next.l0 = request.title ?? entry.l0;
        next.l1 = request.summary ?? entry.l1;
        if (status === "reference") next.importance = Math.min(2, entry.importance);
      }
      const tag = row.status === "review" ? "review" : "kc-" + row.status;
      if (!entry.tags.includes(tag) && entry.tags.length === 10) {
        row.status = "conflict";
        continue;
      }
      next.tags = [...new Set([tag, ...entry.tags])];
      const reason = "KC " + row.status + ": " + request.reason;
      const changed = JSON.stringify(next) !== JSON.stringify(fields(entry));
      const after = changed ? revised(entry, next, reason, at) : entry;
      if (changed) changes.push({ scope, id: entry.id, before: row.digest, original: fields(entry),
        after: fingerprint(after), next, reason });
      if (!next.archived && scope.startsWith("project:")) {
        index.push({ category: next.category, id: entry.id, revision: after.revision, title: next.l0,
          summary: next.l1, status, createdAt: entry.createdAt });
      }
      if (!next.archived) canonical.set(signature, entry.id);
    }
    if (scope.startsWith("project:")) projects.push({ scope, index });
  }
  if (requests.size) throw Error("KC_MISSING_SOURCE");
  return { version: 1, at, rows, changes, projects };
}

export async function apply(vault, batch, rollback = false) {
  if (batch.version !== 1 || !Array.isArray(batch.changes)) throw Error("KC_CONFIG");
  const lock = join(vault.vault, ".migration.lock");
  await checkVault(vault.vault);
  await mkdir(lock, { mode: 0o700 });
  try {
    const store = createVault({ ...vault, enabled: true });
    const conflicts = [];
    let applied = 0, unchanged = 0;
    for (const scope of new Set(batch.changes.map(row => row.scope))) {
      const byId = new Map(batch.changes.filter(row => row.scope === scope).map(row => [row.id, row]));
      const state = await store.snapshot(scope);
      let dirty = false;
      const entries = state.entries.map(entry => {
        const item = byId.get(entry.id);
        if (!item) return entry;
        byId.delete(entry.id);
        const current = fingerprint(entry);
        const undoReason = "KC rollback " + item.after;
        if ((!rollback && current === item.after) || (rollback && (current === item.before ||
            (entry.history.at(-1)?.reason === undoReason && JSON.stringify(fields(entry)) === JSON.stringify(item.original))))) {
          unchanged++;
          return entry;
        }
        if (current !== (rollback ? item.after : item.before)) {
          conflicts.push({ scope, id: entry.id });
          return entry;
        }
        const result = rollback ? revised(entry, item.original, undoReason, new Date().toISOString())
          : revised(entry, item.next, item.reason, batch.at);
        if (!rollback && fingerprint(result) !== item.after) throw Error("KC_CONFLICT");
        dirty = true;
        applied++;
        return result;
      });
      for (const id of byId.keys()) conflicts.push({ scope, id });
      if (dirty) await store.backend.save(scope, entries);
    }
    return { applied, unchanged, conflicts };
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, configFile, report, decisions] = process.argv.slice(2);
  if (!["preview", "apply", "resume", "rollback"].includes(mode) || !configFile || !report) throw Error("KC_CONFIG");
  const config = await readJson(configFile, null);
  const vault = resolve(configFile, "..", config.vault);
  if (mode === "preview") {
    const items = decisions ? await readJson(decisions, null) : [];
    const batch = await preview(vault, items);
    if (decisions && resolve(decisions) === resolve(report)) throw Error("KC_CONFIG");
    if (resolve(configFile) === resolve(report)) throw Error("KC_CONFIG");
    await writeJson(report, batch, { flush: true });
    console.log(JSON.stringify({ reviewed: batch.rows.length, changes: batch.changes.length,
      pending: batch.rows.filter(r => ["unreviewed", "review", "conflict", "restricted"].includes(r.status)).length }));
  } else {
    const result = await apply({ ...config, vault }, await readJson(report, null), mode === "rollback");
    console.log(JSON.stringify({ ...result, conflicts: result.conflicts.length }));
    if (result.conflicts.length) process.exitCode = 2;
  }
}
