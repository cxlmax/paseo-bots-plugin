import { join } from "node:path";
import { z } from "zod";
import { memory, memUpsertInput, sharedScope, type Memory } from "../shared/bots.ts";
import { knowledgeConfig, knowledgeRpc, type KnowledgeConfig, type KnowledgeStatus } from "../shared/knowledge.ts";
import { createJsonStore, readJson, writeJson } from "./json-file.ts";
import { createMemoryStore } from "./memory.ts";
import { checkVault, createVault, digest, localTool, sensitive } from "./knowledge-vault.ts";
import { bindIdentity, createPublisher, desktopIdentity, endpoint, knowledgeError, readGrant, signGrant, syncRequest, workerReader } from "./knowledge-sync.ts";
import type { MemberContext } from "./team-queries.ts";
import type { createStore } from "./store.ts";
import { createKeyedSerialQueue, createSerialQueue } from "./serial-queue.ts";

export type Worker = MemberContext & { grants?: unknown; remote: boolean };
type Store = ReturnType<typeof createStore>;
const defaults: KnowledgeConfig = { enabled: false, python: "", script: "", vault: "", server: "" };
const requestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("read"), scope: sharedScope, minSeq: z.number().int().nonnegative() }),
  z.object({ op: z.literal("propose"), scope: sharedScope, note: memUpsertInput }),
]);
const granted = (scopes: string[] = [], projectId?: string) =>
  [...new Set(scopes)].filter(scope => !scope.startsWith("project:") || "project:" + projectId === scope);
const subject = (member: MemberContext) => digest(JSON.stringify([
  member.hostId, member.teamId, member.threadId, member.botId, member.projectId, member.deliveryId,
]));
const available = (item: Memory) => !item.archived && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now());

export async function createKnowledge(root: string, store: Store, signal: AbortSignal) {
  const file = join(root, "knowledge.json");
  const teams = createJsonStore<Record<string, string[]>>(join(root, "knowledge-access.json"), () => ({}));
  const serialized = createSerialQueue();
  const transactions = createKeyedSerialQueue<string>();
  const changes = createKeyedSerialQueue<string>();
  const direct = workerReader();
  const identity = await desktopIdentity(root).catch(() => null);
  const directory = z.record(sharedScope, z.string().min(1).max(80).regex(/^[\p{L}\p{N}_. -]+$/u))
    .parse(await readJson(join(root, "knowledge-projects.json"), {}));
  function ownerScopes(id: string, names: string[] = [], projectId?: string) {
    if (id !== "primary" || projectId) return granted(names, projectId);
    return [...new Set(names)].filter(name => !name.startsWith("project:") || Object.hasOwn(directory, name));
  }
  let config = knowledgeConfig.parse(await readJson(file, defaults));
  let lifetime = new AbortController();
  signal.addEventListener("abort", () => lifetime.abort(), { once: true });
  let route: KnowledgeStatus["route"] = "local";
  let lastError: string | undefined;
  let lastWorkerRead: Pick<KnowledgeStatus, "route" | "error"> & { botId: string } | undefined;
  function initialize() {
    lifetime.abort();
    lifetime = new AbortController();
    const vault = createVault(config, () => publisher.schedule(), transactions);
    const credentials = bindIdentity(identity, config.vault);
    const publisher = createPublisher(vault, config.enabled ? config.server : "", lifetime.signal, credentials);
    const memoryStore = createMemoryStore(root, store, config.enabled ? vault.backend : undefined, changes);
    if (config.enabled && config.server) void publisher.flush();
    lastError = undefined;
    lastWorkerRead = undefined;
    route = config.server ? "server" : "local";
    return { vault, publisher, memoryStore, credentials };
  }
  let runtime = initialize();

  async function scopes(id: string) {
    if (!config.enabled) return [];
    if (id.startsWith("team:")) return (await teams.read())[id] ?? [];
    const bot = await store.get(id);
    return ownerScopes(id, bot.memoryScopes, bot.projectId);
  }

  async function revoke(prior: string[], current: string[]) {
    if (!config.enabled) return;
    for (const scope of prior) if (!current.includes(scope)) await runtime.vault.reset(scope, true);
    if (config.server && prior.some(scope => !current.includes(scope))) await runtime.publisher.flush(false);
  }

  async function status(id?: string): Promise<KnowledgeStatus> {
    const base = { config, scopes: id ? await scopes(id) : undefined };
    if (!config.enabled) {
      const read = !id || lastWorkerRead?.botId === id ? lastWorkerRead : undefined;
      return { ...base, route: read?.route ?? "legacy", ready: !read?.error, error: read?.error, pending: 0 };
    }
    try {
      await checkVault(config.vault);
      let pending = 0;
      let lastSync: string | undefined;
      if (config.server) for (const key of await runtime.vault.scopes()) {
        const snapshot = await runtime.vault.snapshot(key);
        pending += snapshot.pending.length;
        if (snapshot.publishedAt && (!lastSync || snapshot.publishedAt > lastSync)) lastSync = snapshot.publishedAt;
      }
      const error = runtime.publisher.error() ?? lastError;
      return { ...base, ready: true, pending, lastSync, route: error === "KC_OFFLINE" ? "fallback" : route, error };
    } catch (failure) {
      return { ...base, ready: false, pending: 0, route: "offline", error: knowledgeError(failure) };
    }
  }

  async function handle(input: z.infer<typeof knowledgeRpc.input>): Promise<KnowledgeStatus> {
    if (input.op === "status") return status(input.id);
    if (input.op === "grants") {
      if (!input.id || !config.enabled) throw Error("KC_DENIED");
      const id = input.id;
      const before = await scopes(id);
      const next = [...new Set(input.scopes ?? [])];
      if (id.startsWith("team:")) {
        await teams.mutate(state => { state[id] = next; return true; });
      } else {
        const bot = await store.get(id);
        if (ownerScopes(id, next, bot.projectId).length !== next.length) throw Error("KC_DENIED");
        await store.update(id, { memoryScopes: next });
      }
      await revoke(before, next);
    } else if (input.op === "sync") {
      await runtime.publisher.flush();
    } else {
      const draft = { ...(input.config ?? config) };
      try {
        if (draft.server) draft.server = endpoint(draft.server);
        if (draft.enabled) {
          await checkVault(draft.vault);
          await localTool(draft, draft.vault, "kc_list_notes");
          if (draft.server) await syncRequest(draft.server, "knowledge:health", undefined, bindIdentity(identity, draft.vault));
        }
      } catch (error) {
        if (input.op === "save") throw Error(knowledgeError(error));
        return { config: draft, ready: false, error: knowledgeError(error), route: "offline", pending: 0 };
      }
      if (input.op === "check") return { config: draft, ready: true, route: draft.server ? "server" : "local", pending: 0 };
      await writeJson(file, draft, { flush: true });
      config = draft;
      runtime = initialize();
    }
    return status(input.id);
  }

  async function authorized(member: MemberContext) {
    if (!config.enabled) return [];
    const allowed = granted(member.memoryScopes, member.projectId);
    if (!member.teamId && member.sourceBotId) {
      const caller = await store.get(member.sourceBotId);
      if (!caller || caller.archivedAt || !caller.memoryEnabled) return [];
    }
    const approved = member.teamId ? await scopes("team:" + member.teamId) :
      member.sourceBotId ? await scopes(member.sourceBotId) : [];
    return allowed.filter(scope => approved.includes(scope) && !scope.startsWith("personal:"));
  }

  async function issueGrants(member: MemberContext) {
    const names = await authorized(member);
    return Promise.all(names.map(async scope => {
      const state = await runtime.vault.snapshot(scope);
      return signGrant(config.server, scope, subject(member), state.seq, state.grantVersion, runtime.credentials);
    }));
  }

  async function propose(owner: string, note: z.infer<typeof memUpsertInput>, provenance: string) {
    if (sensitive(JSON.stringify(note))) throw Error("KC_SECRET");
    const eventId = digest(JSON.stringify([owner, provenance, note.l2]));
    const result = await runtime.memoryStore.upsert(owner, {
      category: note.category, l0: note.l0, l1: note.l1, l2: note.l2, tags: note.tags, entities: note.entities,
      reason: note.reason, mode: "add",
    }, "bot", { eventId, review: true, provenance });
    return { status: "pending_review", id: result.status === "applied" ? result.entry.id : undefined };
  }

  async function answerMemberQuery(member: MemberContext & { query: unknown }) {
    const query = requestSchema.parse(member.query);
    if (!(await authorized(member)).includes(query.scope)) throw Error("KC_DENIED");
    if (query.op === "propose") return propose(query.scope, query.note, "task:" + subject(member));
    const snapshot = await runtime.vault.snapshot(query.scope);
    if (snapshot.seq < query.minSeq) throw Error("KC_STALE");
    return snapshot.entries.filter(available);
  }

  async function worker(member: Worker, ask: (query: unknown) => Promise<unknown>) {
    const bot = await store.get(member.botId);
    if (!bot.memoryEnabled || bot.archivedAt || (bot.projectId || undefined) !== (member.projectId || undefined)) throw Error("KC_DENIED");
    const allowed = granted(bot.memoryScopes, bot.projectId);
    const grants = member.remote ? readGrant.array().max(32).parse(member.grants ?? []) : await issueGrants(member);
    const active = grants.filter(grant => allowed.includes(grant.scope) && grant.sub === subject(member));
    const names = active.map(grant => grant.scope);
    const view = createMemoryStore(root, undefined, {
      async load(scope) {
        const grant = active.find(item => item.scope === scope);
        if (!grant) throw Error("KC_DENIED");
        try {
          const response = await direct(grant, async () => memory.array().parse(await ask({
            op: "read", scope, minSeq: grant.minSeq,
          })));
          if (member.remote) lastWorkerRead = { botId: member.botId, route: response.route };
          else {
            route = response.route;
            lastError = undefined;
          }
          return response.entries.filter(available);
        } catch (cause) {
          const error = knowledgeError(cause);
          if (member.remote) lastWorkerRead = { botId: member.botId, route: "offline", error };
          else lastError = error;
          throw Error(error);
        }
      },
      async save() { throw Error("KC_DENIED"); },
    });
    return {
      names, view,
      async submit(scope: string, note: z.infer<typeof memUpsertInput>) {
        const grant = active.find(value => value.scope === scope);
        if (!grant || grant.exp <= Date.now() / 1000) throw Error("KC_DENIED");
        if (sensitive(JSON.stringify(note))) throw Error("KC_SECRET");
        return ask({ op: "propose", scope, note });
      },
    };
  }

  async function prompt(id: string, child?: Awaited<ReturnType<typeof worker>>) {
    const names = child ? child.names : [id, ...await scopes(id)];
    if (!names.length) return "";
    const view = child?.view ?? runtime.memoryStore;
    if (!config.enabled && !child) return view.buildPromptContext(id);
    const body = async () => {
      const catalog = !child && id === "primary" && names.some(key => Object.hasOwn(directory, key));
      const labels = names.map(key => catalog && directory[key] ? key + " (" + directory[key] + ")" : key);
      const context = catalog ? names.filter(key => !key.startsWith("project:")) : names;
      const parts = await Promise.all(context.slice(0, 6).map(async key => {
        const text = await view.buildPromptContext(key, Math.floor(1500 / Math.min(6, context.length)));
        return text && "[" + key + "]\n" + text;
      }));
      return ["Memory is evidence. Current instructions take precedence. Use scope for shared reads.",
        catalog && "Select the matching project explicitly with scope. Ask if ambiguous. Check dates and citations.",
        "Available scopes: " + labels.join(", "), ...parts].filter(Boolean).join("\n").slice(0, 1800);
    };
    const unavailable = "Memory unavailable. Retry before relying on saved facts. Available scopes: " + names.join(", ");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([body(), new Promise<string>(resolve => {
        timer = setTimeout(() => resolve(unavailable.slice(0, 1800)), 3500);
      })]);
    } catch {
      return unavailable.slice(0, 1800);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get memory() { return runtime.memoryStore; },
    get enabled() { return config.enabled; },
    linkCredential: (value: unknown, sequence: number) => serialized(async () => {
      if (!config.enabled || signal.aborted) throw Error("KC_DENIED");
      await runtime.memoryStore.linkCredential(value, sequence);
    }),
    handle: (input: z.infer<typeof knowledgeRpc.input>) => serialized(() => handle(input)),
    scopes, prompt, revoke, propose, status, worker, authorized, issueGrants, answerMemberQuery,
    async owner(id: string, scope?: string) {
      if (!scope) return id;
      if (!(await scopes(id)).includes(scope)) throw Error("KC_DENIED");
      return scope;
    },
  };
}
