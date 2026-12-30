// Offline administrative commands. Source files and reports stay outside the plugin checkout.
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { memory, sharedScope } from "../../shared/bots.ts";
import { readJson, writeJson } from "../../server/json-file.ts";
import { createPublisher, syncExport } from "../../server/knowledge-sync.ts";
import { createVault, digest, manifest, scopeRoot, sensitive } from "../../server/knowledge-vault.ts";
import { deriveL0, deriveL1 } from "../../server/memory.ts";

const label = z.string().regex(/^[\p{L}\p{N}_.-]{1,80}$/u).refine(value => !sensitive(value));
const owner = z.union([z.literal("primary"), z.uuid()]);
const scopeType = z.union([owner, z.templateLiteral(["team:", z.uuid()]), sharedScope]);
const source = z.strictObject({
  id: label, kind: z.enum(["personal", "procedure", "repo", "coding", "work", "bot", "team", "legacy"]),
  scope: scopeType, owner: label, file: z.string().min(1).optional(),
  expected: z.number().int().nonnegative().optional(),
}).refine(({ kind, scope, owner }) => {
  if (kind === "team") return scope === "team:" + owner;
  if (kind === "bot" || kind === "legacy") return scope === owner;
  if (kind === "personal") return scope === "personal:" + owner;
  if (kind === "repo") return scope.startsWith("project:");
  if (kind === "procedure") return scope === "personal:" + owner || scope.startsWith("project:");
  return sharedScope.safeParse(scope).success;
});
const settings = z.strictObject({
  vault: z.string().min(1), server: z.string().default(""), sources: source.array().default([]),
  acceptedGaps: label.array().default([]),
}).refine(config => new Set(config.sources.map(s => s.id)).size === config.sources.length);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const replica = z.object({
  scope: scopeType, seq: z.number().int().nonnegative(), grantVersion: z.number().int().positive(),
  digest: hash, entries: memory.array(), tombstones: hash.array(),
});
const metadata = (dir, name) => join(dir, ".migration", name + ".json");
const fingerprint = entry => digest(JSON.stringify(memory.parse(entry)));
const categories = { personal: "preferences", procedure: "rules", coding: "experience" };

async function inventory(spec) {
  const { id, kind, owner, scope, expected, file } = spec;
  const report = { id, kind, owner, scope, expected: expected ?? null, count: null, rows: [] };
  if (!file) return { report: { ...report, issue: "unavailable" }, items: [] };
  try {
    const info = await stat(file);
    const text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
    let items;
    if (extname(file).toLowerCase() === ".json") {
      report.method = kind === "legacy" ? "assistants.json" : "json";
      items = JSON.parse(text);
      if (!Array.isArray(items)) throw Error("INVALID");
      if (kind === "legacy") {
        const assistant = items.find(item => item.id === owner);
        if (!assistant) throw Error("INVALID");
        items = assistant.memories ?? [];
      }
    } else {
      if (["bot", "team", "legacy"].includes(kind) || !/\.(md|markdown|txt)$/i.test(file)) throw Error("INVALID");
      report.method = "document";
      items = [{ id, text }];
    }
    if (!Array.isArray(items)) throw Error("INVALID");
    report.count = items.length;
    if (expected !== undefined && expected !== items.length) report.issue = "count_mismatch";
    if (expected === undefined && ["coding", "work"].includes(kind)) report.issue = "unknown_total";
    return { report, items, timestamp: info.mtime.toISOString() };
  } catch (error) {
    report.issue = error.code === "ENOENT" ? "missing" : "unreadable";
    return { report, items: [] };
  }
}

function convert(spec, raw, timestamp, previous) {
  const { kind, scope, owner } = spec;
  const l2 = raw.l2 ?? raw.text;
  if (typeof l2 !== "string" || !l2.trim()) throw Error("INVALID");
  const sourceId = z.string().min(1).max(160).parse(raw.id ?? digest(l2));
  const key = digest(JSON.stringify([kind, owner, scope, spec.id, sourceId]));
  const native = ["bot", "team", "legacy"].includes(kind);
  const id = native ? sourceId : "import-" + key;
  const source = raw.source ?? "user";
  const revision = raw.revision ?? 1;
  const updatedAt = raw.updatedAt ?? raw.updated ?? previous.find(item => item.id === id)?.createdAt ?? timestamp;
  const category = raw.category ?? categories[kind] ?? "facts";
  const provenance = [kind, owner, spec.id, sourceId].join("/") + (raw.provenance ? " " + raw.provenance : "");
  const entry = memory.parse({
    ...raw, id, eventId: raw.eventId ?? "import:" + key, provenance, l2, source, revision, updatedAt,
    category, uri: raw.uri ?? "mem://" + category + "/import-" + key,
    l0: raw.l0 ?? deriveL0(l2), l1: raw.l1 ?? deriveL1(l2), tags: raw.tags ?? [], entities: raw.entities ?? [],
    importance: raw.importance ?? 3, pinned: raw.pinned ?? false, archived: raw.archived ?? false,
    accessCount: raw.accessCount ?? 0, createdAt: raw.createdAt ?? updatedAt,
    history: raw.history ?? [{ revision, action: "add", by: source, at: updatedAt, reason: "Imported" }],
  });
  const times = [entry.createdAt, entry.updatedAt, entry.expiresAt, ...entry.history.map(value => value.at)];
  if (times.some(value => value !== undefined && !Number.isFinite(Date.parse(value)))) throw Error("INVALID");
  return { entry, sourceId };
}

function classify(state, entry) {
  const key = digest(entry.eventId || entry.id);
  if (state.tombstones.includes(key) || state.tombstones.includes(digest(entry.id))) return "forgotten";
  const previous = state.entries.find(item => item.id === entry.id || item.eventId === entry.eventId);
  if (previous) return fingerprint(previous) === fingerprint(entry) ? "present" : "conflict";
  if (state.entries.some(item => item.uri === entry.uri)) return "conflict";
  return "new";
}

async function migrate(config, mode, limit) {
  const vault = createVault(config);
  const states = new Map();
  const imports = metadata(config.vault, "receipts");
  const receipts = await readJson(imports, []);
  const aliases = await readJson(metadata(config.vault, "aliases"), []);
  const sources = [];
  const totals = {};
  let applied = 0;
  // A converted store, even an empty one, supersedes old embedded records.
  const converted = new Set(config.sources.filter(s => s.kind === "bot").map(s => s.scope));
  for (const spec of config.sources) {
    const { report, items, timestamp } = await inventory(spec);
    const { scope } = spec;
    sources.push(report);
    if (!states.has(scope)) {
      const state = await readJson(join(scopeRoot(config.vault, scope), ".paseo.json"),
        { scope, entries: [], tombstones: [] });
      if (state.scope !== scope) throw Error("KC_DENIED");
      states.set(scope, state);
    }
    const state = states.get(scope);
    const additions = [];
    for (const raw of items) {
      const row = { status: "invalid" };
      report.rows.push(row);
      if (sensitive(JSON.stringify(raw))) {
        row.status = "sensitive";
        continue;
      }
      let entry;
      try {
        const parsed = convert(spec, raw, timestamp, state.entries);
        entry = parsed.entry;
        if (sensitive(JSON.stringify(entry))) {
          row.status = "sensitive";
          continue;
        }
        Object.assign(row, { sourceId: parsed.sourceId, id: entry.id, revision: entry.revision });
      } catch {
        continue;
      }
      if (spec.kind === "legacy" && converted.has(scope)) {
        row.status = "superseded";
        continue;
      }
      row.status = classify(state, entry);
      if (row.status !== "new") continue;
      const event = digest(entry.eventId || entry.id);
      const alias = aliases.find(item => item.scope === scope && item.event === event);
      if (alias) {
        row.status = alias.content === digest(entry.l2.trim()) ? "duplicate" : "conflict";
        if (state.tombstones.includes(alias.canonical)) row.status = "forgotten";
        row.candidate = alias.id;
        continue;
      }
      const match = state.entries.find(item => item.category === entry.category && item.l2.trim() === entry.l2.trim());
      if (match) {
        row.status = "duplicate";
        row.candidate = match.id;
        if (mode === "import") {
          aliases.push({ scope, event, id: match.id, canonical: digest(match.eventId || match.id), content: digest(entry.l2.trim()) });
          await writeJson(metadata(config.vault, "aliases"), aliases, { flush: true });
        }
        continue;
      }
      if (mode === "import") {
        if (applied >= limit) {
          row.status = "pending";
          continue;
        }
        row.status = "imported";
        applied++;
        additions.push({ scope, id: entry.id, fingerprint: fingerprint(entry) });
      }
      state.entries.push(entry);
    }
    if (additions.length) {
      for (const item of additions) {
        if (!receipts.some(r => r.scope === item.scope && r.id === item.id && r.fingerprint === item.fingerprint)) {
          receipts.push(item);
        }
      }
      await writeJson(imports, receipts, { flush: true });
      await vault.backend.save(scope, state.entries);
    }
    for (const row of report.rows) totals[row.status] = (totals[row.status] ?? 0) + 1;
  }
  const gaps = sources.filter(s => (s.issue || s.rows.some(row => ["sensitive", "duplicate", "invalid"].includes(row.status)))
    && !config.acceptedGaps.includes(s.id)).map(s => s.id);
  const ready = sources.length > 0 && !gaps.length && !totals.conflict && !totals.pending && !totals.new;
  const counts = Object.fromEntries([...states].map(([scope, state]) => [scope, state.entries.length]));
  return { sources, totals, counts, gaps, ready };
}

function summary({ scope, seq, grantVersion, entries, tombstones }) {
  const hashes = entries.map(fingerprint).sort();
  return { scope, seq, grantVersion, count: entries.length, digest: manifest(entries),
    checksum: digest(JSON.stringify([hashes, [...tombstones].sort()])) };
}

async function getReplica(config, expected) {
  const received = replica.parse(await syncExport(config.server, expected.scope));
  if (received.digest !== expected.digest || JSON.stringify(summary(received)) !== JSON.stringify(expected) ||
      received.entries.some(entry => sensitive(JSON.stringify(entry)))) throw Error("KC_CONFLICT");
  return received;
}

async function checkpoint(config, name) {
  const vault = createVault(config);
  const snapshots = [];
  for (const scope of await vault.scopes()) {
    const state = await vault.snapshot(scope);
    const expected = summary(state);
    if (config.server) {
      if (state.seq !== state.ack || state.pending.length) throw Error("KC_PENDING");
      await getReplica(config, expected);
    }
    snapshots.push(expected);
  }
  if (!snapshots.length) throw Error("KC_EMPTY");
  await writeJson(metadata(config.vault, name), snapshots, { flush: true });
  return snapshots;
}

async function restore(config, destination) {
  if (!config.server || !destination) throw Error("KC_CONFIG");
  const saved = await readJson(metadata(config.vault, "move"), null);
  if (!saved?.length) throw Error("KC_CHECKPOINT");
  const target = resolve(destination);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(parent, ".kc-restore-"));
  const vault = createVault({ ...config, vault: staging });
  try {
    for (const expected of saved) {
      const remote = await getReplica(config, expected);
      await vault.mutate(remote.scope, state => {
        Object.assign(state, { seq: remote.seq, ack: remote.seq, grantVersion: remote.grantVersion,
          tombstones: remote.tombstones, entries: remote.entries, render: remote.entries.map(entry => entry.id) });
      });
      if (JSON.stringify(summary(await vault.snapshot(remote.scope))) !== JSON.stringify(expected)) throw Error("KC_CONFLICT");
    }
    for (const name of ["cutover", "move", "receipts", "aliases"]) {
      const state = await readJson(metadata(config.vault, name), null);
      if (state) await writeJson(metadata(staging, name), state, { flush: true });
    }
    await rename(staging, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { verified: saved.length };
}

async function rollback(config) {
  const vault = createVault(config);
  const receipts = await readJson(metadata(config.vault, "receipts"), null);
  if (!receipts) throw Error("KC_CHECKPOINT");
  const cutover = await readJson(metadata(config.vault, "cutover"), []);
  const review = [];
  let removed = 0;
  for (const scope of new Set(receipts.map(item => item.scope))) {
    const state = await vault.snapshot(scope);
    const baseline = cutover.find(item => item.scope === scope);
    if (baseline && state.seq < baseline.seq) throw Error("KC_CONFLICT");
    const keep = [];
    for (const entry of state.entries) {
      const receipt = receipts.find(item => item.scope === scope && item.id === entry.id);
      if (!receipt || receipt.fingerprint !== fingerprint(entry)) {
        keep.push(entry);
        if (receipt) review.push({ scope, id: entry.id });
      } else {
        removed++;
      }
    }
    await vault.backend.save(scope, keep);
  }
  return { removed, review, ready: !review.length };
}

export async function run(mode, file, argument) {
  const config = settings.parse(await readJson(file, null));
  const root = dirname(resolve(file));
  config.vault = resolve(root, config.vault);
  config.enabled = true;
  for (const source of config.sources) if (source.file) source.file = resolve(root, source.file);
  if (["preview", "reconcile"].includes(mode)) return migrate(config, mode, Infinity);
  if (mode === "restore") return restore(config, argument);
  const lock = join(config.vault, ".migration.lock");
  await mkdir(config.vault, { recursive: true, mode: 0o700 });
  await mkdir(lock, { mode: 0o700 });
  try {
    if (mode === "import") {
      const limit = argument === undefined ? Infinity : z.coerce.number().int().positive().parse(argument);
      return await migrate(config, mode, limit);
    }
    if (mode === "cutover") {
      const report = await migrate(config, "reconcile", Infinity);
      if (!report.ready) throw Error("KC_REVIEW");
      return { scopes: await checkpoint(config, "cutover") };
    }
    if (mode === "checkpoint") return { scopes: await checkpoint(config, "move") };
    if (mode === "rollback") return await rollback(config);
    if (mode === "publish" && config.server) {
      const controller = new AbortController();
      const publisher = createPublisher(createVault(config), config.server, controller.signal);
      try {
        await publisher.flush();
        if (publisher.error()) throw Error(publisher.error());
        return { published: true };
      } finally {
        controller.abort();
      }
    }
    throw Error("KC_CONFIG");
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(...process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (result.ready === false && ["reconcile", "rollback"].includes(process.argv[2])) process.exitCode = 2;
  }).catch(error => {
    const reason = /^KC_[A-Z_]+$/.test(error.message) ? error.message : error.code === "EEXIST" ? "KC_LOCKED" : "KC_INVALID";
    console.error(JSON.stringify({ error: reason }));
    process.exitCode = 1;
  });
}
