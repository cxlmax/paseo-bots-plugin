import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { Client, StdioClientTransport } from "#server-dependencies";
import { memory, type Memory } from "../shared/bots.ts";
import type { KnowledgeConfig } from "../shared/knowledge.ts";
import { proxyEnvName } from "./http-proxy.ts";
import { readJson, replaceFile, writeJson } from "./json-file.ts";
import type { MemoryBackend } from "./memory.ts";
import { createKeyedSerialQueue } from "./serial-queue.ts";

export type Publication = {
  scope: string; seq: number; opId: string; grantVersion: number; reset?: boolean;
  changes: { id: string; entry: Memory | null }[]; tombstones?: string[];
};
export type VaultState = {
  scope: string; seq: number; grantVersion: number; entries: Memory[];
  pending: Publication[]; ack: number; publishedAt?: string; tombstones: string[];
  render?: string[]; nextExpiry?: number;
};
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const manifest = (entries: Memory[]) => digest(JSON.stringify(entries.map(({ id, revision }) =>
  [id, revision] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
export const scopeRoot = (vault: string, scope: string) => join(vault, "scopes", digest(scope));
export const notePath = (id: string) => "wiki/memory/" + digest(id) + ".md";
const visible = (entry: Memory) => !entry.archived && (!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now());

async function checkPath(path: string, kind: "directory" | "file", required = false) {
  const info = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info && !required) return false;
  if (!(kind === "directory" ? info?.isDirectory() : info?.isFile())) throw Error("KC_CONFIG");
  return true;
}

// A missing configured volume must never turn into a new empty vault. Inspect each
// existing component before traversing it, including Windows directory junctions.
export async function checkVault(root: string, scope?: string) {
  if (!isAbsolute(root)) throw Error("KC_CONFIG");
  await checkPath(root, "directory", true);
  if (!await checkPath(join(root, "scopes"), "directory") || !scope) return;
  const dir = scopeRoot(root, scope);
  if (!await checkPath(dir, "directory")) return;
  await checkPath(join(dir, ".paseo.json"), "file");
  await checkPath(join(dir, ".paseo.json.tmp"), "file");
  if (await checkPath(join(dir, "wiki"), "directory")) await checkPath(join(dir, "wiki", "memory"), "directory");
}

export function sensitive(value: string) {
  return /-----BEGIN (?:\w+ )*PRIVATE KEY-----|(?:\b(?:authorization|bearer|set-cookie|cookie|password|passwd|api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key|token)\b|密钥|密码|口令|令牌)["']?\s*(?:[:=：]|\bis\b|\s)\s*["']?[^\s"']{4,}|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[a-z0-9_-]{12,}|:\/\/[^/\s:@]+:[^\s/@]+@/iu.test(value);
}

export async function localTool(config: KnowledgeConfig, vault: string, name: string, args: Record<string, unknown> = {}) {
  if (![vault, config.python, config.script].every(isAbsolute) || !(await lstat(vault)).isDirectory() ||
    !(await lstat(config.script)).isFile()) throw Error("KC_CONFIG");
  const proxy = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => proxyEnvName.test(key) && value !== undefined)) as Record<string, string>;
  const transport = new StdioClientTransport({
    command: config.python, args: ["-X", "utf8", config.script], cwd: dirname(config.script),
    env: { ...proxy, KC_VAULT_PATH: await realpath(vault), PYTHONUTF8: "1", PYTHONNOUSERSITE: "1" },
    stderr: "ignore",
  });
  const client = new Client({ name: "Paseo Bots", version: "1.0.0" });
  const options = { signal: AbortSignal.timeout(5000), timeout: 5000 };
  try {
    await client.connect(transport, options);
    const { tools } = await client.listTools(undefined, options);
    for (const required of ["kc_list_notes", "kc_query_vault", "kc_read_note", name]) {
      if (!tools.some(tool => tool.name === required && tool.inputSchema.type === "object")) throw Error("KC_PROTOCOL");
    }
    const result = await client.callTool({ name, arguments: args }, undefined, options);
    if (result.isError || !result.structuredContent) throw Error("KC_PROTOCOL");
    return result.structuredContent;
  } finally {
    await client.close();
  }
}

async function replace(path: string, text: string) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, text, { flag: "wx", mode: 0o600, flush: true });
    await replaceFile(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

function markdown(entry: Memory) {
  const values = {
    title: entry.l0, type: "concept", description: entry.l1, tags: entry.tags, aliases: [],
    created: entry.createdAt.slice(0, 10), updated: entry.updatedAt.slice(0, 10), status: "stable",
    generated: { by: "paseo-bots", at: entry.updatedAt },
    "x-paseo-id": entry.id, "x-paseo-revision": entry.revision, "x-paseo-uri": entry.uri,
  };
  const fields = Object.entries(values).map(([key, value]) => key + ": " + JSON.stringify(value));
  return ["---", ...fields, "---", "", entry.l2, ""].join("\n");
}

async function materialize(dir: string, state: VaultState) {
  const active = state.entries.filter(visible);
  const dates = active.flatMap(item => item.expiresAt ? [Date.parse(item.expiresAt)] : []);
  state.nextExpiry = dates.length ? Math.min(...dates) : undefined;
  const notes = new Map(active.map(item => [item.id, item]));
  await mkdir(join(dir, "wiki", "memory"), { recursive: true, mode: 0o700 });
  if (await realpath(join(dir, "wiki", "memory")) !== resolve(dir, "wiki", "memory")) throw Error("KC_CONFIG");
  for (const id of state.render ?? []) {
    const entry = notes.get(id);
    const path = join(dir, notePath(id));
    if (entry) await replace(path, markdown(entry));
    else await rm(path, { force: true });
  }
  const links = active.map(item => "- [" + item.l0.replace(/[\[\]\r\n]/g, " ") + "](" + notePath(item.id) + ")");
  await replace(join(dir, "index.md"), ['---', 'okf_version: "0.3"', 'title: "Memory index"', '---', '', ...links, ''].join("\n"));
  const today = new Date().toISOString().slice(0, 10);
  await replace(join(dir, "log.md"), "## " + today + "\n\n- Published local revision " + state.seq + ".\n");
}

export function createVault(config: KnowledgeConfig, onCommit?: () => void, serialize = createKeyedSerialQueue<string>()) {
  const filename = (scope: string) => join(scopeRoot(config.vault, scope), ".paseo.json");
  const file = (state: VaultState) => writeJson(filename(state.scope), state, { flush: true });
  const initialized = new Set<string>();

  async function recover(state: VaultState) {
    if (!state.render) return;
    await materialize(scopeRoot(config.vault, state.scope), state);
    delete state.render;
    await file(state);
  }

  async function load(scope: string): Promise<VaultState> {
    await checkVault(config.vault, scope);
    const state = await readJson<VaultState>(filename(scope), {
      scope, entries: [], seq: 0, ack: 0, pending: [], grantVersion: 1, tombstones: [],
    });
    if (state.scope !== scope) throw Error("KC_DENIED");
    if (state.seq && (!initialized.has(scope) || (state.nextExpiry && state.nextExpiry <= Date.now()))) {
      const missing = new Set(state.render ?? []);
      for (const entry of state.entries) {
        const path = join(scopeRoot(config.vault, scope), notePath(entry.id));
        const exists = await lstat(path).catch(error => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (exists && !exists.isFile()) throw Error("KC_CONFIG");
        if (Boolean(exists) !== visible(entry)) missing.add(entry.id);
      }
      if (missing.size) state.render = [...missing];
      initialized.add(scope);
    }
    await recover(state);
    return state;
  }

  function mutate<T>(scope: string, fn: (state: VaultState) => Promise<T> | T) {
    return serialize(scope)(async () => {
      const state = await load(scope);
      const value = await fn(state);
      await file(state);
      await recover(state);
      return value;
    });
  }

  function publish(state: VaultState, changes: Publication["changes"], reset = false) {
    state.seq++;
    const event = { scope: state.scope, opId: randomUUID(), seq: state.seq, grantVersion: state.grantVersion, changes };
    if (reset || !config.server || !state.ack || changes.some(change => !change.entry)) {
      state.pending = [{ ...event, reset: true, tombstones: [...state.tombstones],
        changes: state.entries.map(entry => ({ id: entry.id, entry })) }];
    } else state.pending.push(event);
  }

  const backend: MemoryBackend = {
    load: scope => serialize(scope)(async () => (await load(scope)).entries),
    async save(scope, next, linkedId) {
      const entries = memory.array().parse(next);
      const incoming = new Map(entries.map(entry => [entry.id, entry]));
      if (incoming.size !== entries.length) throw Error("MEMORY_CONFLICT");
      await mutate(scope, state => {
        const previous = new Map(state.entries.map(entry => [entry.id, entry]));
        const changes: Publication["changes"] = [];
        for (const entry of entries) {
          const original = previous.get(entry.id);
          if (original && JSON.stringify(original) === JSON.stringify(entry)) continue;
          if ((original?.eventId?.startsWith("credential:") || entry.eventId?.startsWith("credential:")) &&
              linkedId !== entry.id) throw Error("KC_DENIED");
          if (original && entry.revision <= original.revision) throw Error("MEMORY_CONFLICT");
          if (state.tombstones.includes(digest(entry.eventId || entry.id))) throw Error("KC_FORGOTTEN");
          if (sensitive(JSON.stringify(entry))) throw Error("KC_SECRET");
          changes.push({ id: entry.id, entry });
        }
        for (const entry of state.entries) if (!incoming.has(entry.id)) {
          if (entry.eventId?.startsWith("credential:")) throw Error("KC_DENIED");
          state.tombstones.push(digest(entry.eventId || entry.id));
          changes.push({ id: entry.id, entry: null });
        }
        if (!changes.length) return;
        state.entries = entries;
        state.render = changes.map(({ id }) => id);
        publish(state, changes);
      });
      onCommit?.();
    },
    async verify(scope, entry) {
      const path = notePath(entry.id);
      await checkPath(join(scopeRoot(config.vault, scope), path), "file", true);
      const result = await localTool(config, scopeRoot(config.vault, scope), "kc_read_note", { path });
      const note = z.object({ path: z.literal(path), content: z.string(),
        frontmatter: z.object({ "x-paseo-id": z.literal(entry.id), "x-paseo-revision": z.literal(entry.revision) }) }).parse(result);
      if (note.content.trim().replace(/\r\n/g, "\n") !== entry.l2.trim().replace(/\r\n/g, "\n")) throw Error("MEMORY_CONFLICT");
    },
    async query(scope, query) {
      const result = await localTool(config, scopeRoot(config.vault, scope), "kc_query_vault", { query, expand_hops: 1 });
      const rows = z.object({ results: z.array(z.object({ rel_path: z.string() })) }).parse(result);
      const paths = new Set(rows.results.map(row => row.rel_path));
      return (await backend.load(scope)).filter(entry => paths.has(notePath(entry.id))).map(entry => entry.id);
    },
  };

  async function scopes() {
    await checkVault(config.vault);
    const root = join(config.vault, "scopes");
    const dirs = await readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const names: string[] = [];
    for (const dir of dirs) {
      if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(dir.name)) continue;
      const path = join(root, dir.name, ".paseo.json");
      if (!await checkPath(path, "file")) continue;
      const state = await readJson<VaultState | null>(path, null);
      if (!state || digest(state.scope) !== dir.name) throw Error("KC_CONFIG");
      names.push(state.scope);
    }
    return names;
  }

  return {
    backend, scopes, mutate,
    snapshot: (scope: string) => serialize(scope)(() => load(scope)),
    async reset(scope: string, revoke = false) {
      await mutate(scope, state => {
        if (revoke) state.grantVersion++;
        publish(state, [], true);
      });
      onCommit?.();
    },
    async applyExternal(scope: string, id: string, revision: number) {
      const entries = await backend.load(scope);
      const entry = entries.find(item => item.id === id);
      if (!entry || entry.revision !== revision || !visible(entry)) throw Error("MEMORY_CONFLICT");
      const path = join(scopeRoot(config.vault, scope), notePath(id));
      await checkPath(path, "file", true);
      const text = await readFile(path, "utf8");
      const header = markdown(entry).split("\n---\n")[0] + "\n---\n";
      if (!text.startsWith(header)) throw Error("MEMORY_CONFLICT");
      const l2 = text.slice(header.length).trim();
      if (!l2) throw Error("MEMORY_CONFLICT");
      const at = new Date().toISOString();
      Object.assign(entry, { l2, revision: revision + 1, updatedAt: at });
      entry.history.push({ by: "user", action: "update", at, revision: revision + 1, reason: "Reviewed external edit" });
      await backend.save(scope, entries);
    },
  };
}
export type KnowledgeVault = ReturnType<typeof createVault>;
