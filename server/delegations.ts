import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoAgentConfig, PaseoAgentTimelineHandle, PaseoApi } from "@getpaseo/client";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { createSerialQueue } from "./serial-queue.ts";
import { readJson, writeJson } from "./json-file.ts";
import { queryChannel, queryResponder, type QueryExchange, type QueryHandlers, type QueryRequest } from "./team-queries.ts";

import { DELEGATION_BOT_KEY, DELEGATION_TASK_KEY } from "../shared/delegation.ts";
export { DELEGATION_BOT_KEY, DELEGATION_TASK_KEY };
const taskIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Address = ReturnType<PaseoApi["agents"]["ref"]>["address"];
export type BotAddress = { hostId: string; botId: string };
export type DelegationSource = {
  source: Address;
  sourceBotId?: string;
  parentTaskId?: string;
  ancestorBotIds?: (string | BotAddress)[];
};
type Launch = DelegationSource & {
  taskId?: string;
  grants?: unknown;
  projectId?: string;
  memoryScopes?: string[];
  hubSource?: true;
  receiverHostId?: string;
  resultKey?: string;
  botId: string;
  targetName: string;
  cwd: string;
  workspaceId: string;
  config: PaseoAgentConfig;
  prompt: string;
};
type Outcome = PluginHookEvents["agent.turn.after"]["outcome"];
type Phase = "creating" | "running" | "completed" | "failed" | "canceled";
type Delivery = "pending" | "sending" | "accepted" | "unknown" | "unreachable";
type Record = Launch & {
  taskId: string;
  agentId: string;
  messageId: string;
  phase: Phase;
  turnId?: string;
  outcomes?: { turnId: string | null; outcome: Outcome }[];
  creationAttempts?: number;
  startError?: string;
  creationConfirmed?: true;
  result?: string;
  delivery?: Delivery;
  deliveryError?: string;
};
type Outgoing = Pick<Record, "source" | "taskId" | "targetName" | "agentId" | "phase" | "startError" |
  "delivery" | "deliveryError" | "result" | "sourceBotId"> & { hostId: string; resultKey: string; botId?: string };
type RemoteState = Pick<Outgoing, "phase" | "agentId" | "result" | "startError"> & {
  botId?: string; projectId?: string; memoryScopes?: string[]; queries?: QueryRequest[];
};
type AgentIdentity = {
  id: string;
  cwd: string;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  background?: boolean;
  labels?: Readonly<{ [key: string]: string }>;
  metadata?: Readonly<RecordMap>;
};
type RecordMap = { [key: string]: unknown };
type Page = Awaited<ReturnType<PaseoAgentTimelineHandle["refetch"]>>;
type TimelineEntry = Page["entries"][number];

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isMessage({ item }: TimelineEntry, id: string): boolean {
  return (item.type === "user_message" && (item.clientMessageId === id || item.messageId === id)) ||
    (item.type === "tool_call" && item.callId === "paseo-agent-message:" + id);
}

async function timelineFromMessage(timeline: PaseoAgentTimelineHandle, messageId: string) {
  const pages: TimelineEntry[][] = [];
  let cursor: NonNullable<Page["startCursor"]> | undefined;
  do {
    const page: Page = await timeline.refetch({
      ...(cursor ? { direction: "before", cursor } : { direction: "tail" }),
      projection: "canonical", limit: 100,
    });
    if (page.error) throw new Error(page.error);
    const index = page.entries.findIndex((entry) => isMessage(entry, messageId));
    if (index >= 0) return [...page.entries.slice(index), ...pages.reverse().flat()];
    pages.push(page.entries);
    cursor = page.hasOlder ? page.startCursor ?? undefined : undefined;
  } while (cursor);
  return [];
}

function firstTurn(entries: TimelineEntry[]) {
  const nextUser = entries.findIndex(({ item }, index) => index > 0 &&
    (item.type === "user_message" || (item.type === "tool_call" && item.agentMessage)));
  const first = nextUser < 0 ? entries : entries.slice(0, nextUser);
  const turnId = first.find((entry) => entry.turnId)?.turnId;
  const output = turnId ? entries.filter((entry) => entry.turnId === turnId) : [];
  const text = output.findLast(({ item }) => item.type === "assistant_message" && item.text.trim())?.item;
  const error = output.findLast(({ item }) => item.type === "error")?.item;
  return { turnId, text: text?.type === "assistant_message" ? text.text.trim() : "",
    error: error?.type === "error" ? error.message : undefined };
}

export function createDelegations(root: string, stopped: () => boolean) {
  const channel = queryChannel();
  const respond = queryResponder();
  const directory = join(root, "delegations");
  const serialized = createSerialQueue();
  const file = (id: string) => join(directory, id + ".json");
  async function read(id: unknown): Promise<Record | undefined> {
    if (typeof id !== "string" || !taskIdPattern.test(id)) return;
    return readJson<Record | undefined>(file(id), undefined);
  }
  const outgoing = join(root, "outgoing-delegations");
  const remoteFile = (id: string) => join(outgoing, id + ".json");
  async function readRemote(id: string) {
    if (taskIdPattern.test(id)) return readJson<Outgoing | undefined>(remoteFile(id), undefined);
  }
  const save = (record: Record | Outgoing) => writeJson("hostId" in record ? remoteFile(record.taskId) : file(record.taskId), record);

  async function owned(id: string, source: Address) {
    const record = await read(id) ?? await readRemote(id);
    if (!record || record.source.serverId !== source.serverId || record.source.agentId !== source.agentId ||
        ("receiverHostId" in record && record.receiverHostId)) throw new Error("BOT_DELEGATION_NOT_FOUND");
    return record;
  }

  async function matchingDelegation(agent: AgentIdentity) {
    const record = await read(agent.metadata?.[DELEGATION_TASK_KEY]);
    if (record && record.agentId === agent.id && record.botId === agent.metadata?.[DELEGATION_BOT_KEY] &&
      record.cwd === agent.cwd && record.workspaceId === agent.workspaceId) return record;
  }

  async function chatIdentity(agent: AgentIdentity) {
    const record = await matchingDelegation(agent);
    const parentId = agent.parentAgentId ?? agent.labels?.["paseo.parent-agent-id"];
    const parentServerId = agent.labels?.["paseo.parent-server-id"];
    // Hub can archive its workspace and detach the cross-workspace child before its first turn ends.
    if (record?.hubSource && !parentId && !parentServerId && !agent.background) return record;
    if (record && record.source.agentId === parentId && (!parentServerId || parentServerId === record.source.serverId)) return record;
  }

  async function identity(agent: AgentIdentity) {
    if (!agent.background) return chatIdentity(agent);
  }

  async function* ancestorBots(source: DelegationSource) {
    const addressOf = (id: string | BotAddress) => typeof id === "string" ? { hostId: source.source.serverId, botId: id } : id;
    yield* (source.ancestorBotIds ?? []).map(addressOf);
    let taskId = source.parentTaskId;
    let address = source.source;
    let botId = source.sourceBotId;
    const visited = new Set<string>();
    while (taskId) {
      if (visited.has(taskId)) throw new Error("BOT_DELEGATION_NOT_FOUND");
      visited.add(taskId);
      const parent = await read(taskId);
      if (!parent || parent.agentId !== address.agentId || (parent.receiverHostId ?? parent.source.serverId) !== address.serverId || parent.botId !== botId) {
        throw new Error("BOT_DELEGATION_NOT_FOUND");
      }
      if (parent.sourceBotId) yield { hostId: parent.source.serverId, botId: parent.sourceBotId };
      yield* (parent.ancestorBotIds ?? []).map(addressOf);
      taskId = parent.parentTaskId;
      address = parent.source;
      botId = parent.sourceBotId;
    }
  }

  async function assertAcyclic(source: DelegationSource, target: string, hostId = source.source.serverId) {
    const ancestors: BotAddress[] = [];
    if (source.sourceBotId) {
      if (source.source.serverId === hostId && source.sourceBotId === target) throw new Error("BOT_DELEGATION_SELF");
      ancestors.push({ hostId: source.source.serverId, botId: source.sourceBotId });
    }
    for await (const bot of ancestorBots(source)) {
      if (bot.hostId === hostId && bot.botId === target) throw new Error("BOT_DELEGATION_CYCLE");
      ancestors.push(bot);
    }
    return ancestors;
  }

  async function launch(paseo: PaseoApi, record: Record) {
    record.creationAttempts = (record.creationAttempts ?? 0) + 1;
    await save(record);
    const handle = await paseo.workspaces.ref(record.workspaceId).agents.create({
      agentId: record.agentId, idempotencyKey: "bot-delegation:" + record.taskId,
      clientMessageId: record.messageId, parent: record.source, background: false,
      config: record.config, title: record.targetName, prompt: record.prompt,
      metadata: { [DELEGATION_BOT_KEY]: record.botId, [DELEGATION_TASK_KEY]: record.taskId },
    });
    if (handle.id !== record.agentId) throw new Error("BOT_DELEGATION_START_FAILED");
    record.creationConfirmed = true;
    record.phase = "running";
    delete record.startError;
    await save(record);
  }

  async function deliver(paseo: PaseoApi, record: Record | Outgoing) {
    if ("receiverHostId" in record && record.receiverHostId) return;
    if (!record.result || stopped() || record.delivery === "accepted" || record.delivery === "unreachable") return;
    const source = paseo.agents.ref(record.source.agentId);
    if (record.delivery === "unknown" || record.delivery === "sending") {
      if (record.delivery === "sending") {
        record.delivery = "unknown";
        await save(record);
      }
      const entries = await timelineFromMessage(source.timeline, record.taskId);
      if (entries.length) {
        record.delivery = "accepted";
        delete record.deliveryError;
        await save(record);
      }
      return;
    }
    const snapshot = (await source.refresh())?.agent;
    if (!snapshot || snapshot.archivedAt) {
      record.delivery = "unreachable";
      record.deliveryError = snapshot?.archivedAt ? "The originating session is archived." : "The originating session is unavailable.";
      await save(record);
      return;
    }
    record.delivery = "sending";
    await save(record);
    try {
      await source.send(record.result, { sourceAgentId: record.agentId,
        ...("hostId" in record && { sourceAgentServerId: record.hostId }), messageId: record.taskId, activeTurnBehavior: "queue" });
      record.delivery = "accepted";
      delete record.deliveryError;
    } catch (error) {
      const message = reason(error);
      // These errors occur before the daemon enqueues the message.
      if (message === "Agent not found: " + record.source.agentId) record.delivery = "unreachable";
      else if (/^Transport not connected \(status: [^)]+\)$/.test(message) ||
        message.startsWith("Agent " + record.source.agentId + " references unavailable provider ")) record.delivery = "pending";
      else record.delivery = "unknown";
      record.deliveryError = message;
    }
    await save(record);
  }

  async function complete(paseo: PaseoApi, record: Record, outcome: Outcome, result: ReturnType<typeof firstTurn>) {
    delete record.grants;
    record.turnId = result.turnId;
    delete record.outcomes;
    if (outcome.kind === "completed" && result.turnId && result.text) {
      record.phase = "completed";
      record.result = result.text;
    } else {
      record.phase = outcome.kind === "canceled" ? "canceled" : "failed";
      const detail = outcome.kind === "failed" ? outcome.error.message : outcome.kind === "canceled" ? outcome.reason
        : !result.turnId ? "Could not identify the task's first turn." : "The task produced no assistant response.";
      record.result = record.targetName + (record.phase === "canceled" ? " canceled the delegated task. " : " could not complete the delegated task. ") + detail;
    }
    record.delivery = "pending";
    await save(record);
    await deliver(paseo, record);
  }

  async function recoverRecord(paseo: PaseoApi, record: Record) {
    if (record.result) return deliver(paseo, record);
    const handle = paseo.agents.ref(record.agentId);
    let snapshot = (await handle.refresh())?.agent;
    if (!snapshot && record.phase === "creating" && (record.creationAttempts ?? 0) < 2) {
      const source = !record.receiverHostId && (await paseo.agents.ref(record.source.agentId).refresh())?.agent;
      if (record.receiverHostId || (source && !source.archivedAt)) {
        try {
          await launch(paseo, record);
          return;
        } catch (error) {
          record.startError = reason(error);
          await save(record);
          snapshot = (await handle.refresh())?.agent;
        }
      }
    }
    if (!snapshot || !(await identity(snapshot))) {
      await complete(paseo, record, { kind: "failed", error: { message: record.startError ?? "The task session is unavailable." } },
        { text: "", turnId: undefined, error: undefined });
      return;
    }
    if (record.phase === "creating") {
      record.creationConfirmed = true;
      record.phase = "running";
      delete record.startError;
      await save(record);
    }
    if (snapshot.status === "initializing") return;
    const result = firstTurn(await timelineFromMessage(handle.timeline, record.messageId));
    const event = result.turnId && record.outcomes?.find((item) => item.turnId === result.turnId);
    if (event) return complete(paseo, record, event.outcome, result);
    if (!snapshot.archivedAt && (snapshot.status === "running" || snapshot.pendingPermissions?.length) &&
        (!result.turnId || !snapshot.activeTurn || snapshot.activeTurn.turnId === result.turnId)) return;
    if (snapshot.archivedAt) {
      await complete(paseo, record, { kind: "canceled", reason: "The task session was archived before its first-turn outcome was confirmed." }, result);
      return;
    }
    const failure = result.error ?? record.startError ?? "The host did not retain the task's first-turn outcome.";
    await complete(paseo, record, { kind: "failed", error: { message: failure } }, result);
  }

  function files(path = directory) {
    return readdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
  }

  async function recover(paseo: PaseoApi, except?: string) {
    if (stopped()) return;
    for (const name of await files()) {
      if (stopped()) break;
      if (!name.endsWith(".json") || name === except + ".json") continue;
      const id = name.slice(0, -5);
      await serialized(async () => {
        const record = await read(id);
        if (!record || (record.receiverHostId && record.result) || record.delivery === "accepted" || record.delivery === "unreachable") return;
        await recoverRecord(paseo, record);
      }).catch((error) => console.warn("Could not recover Bot delegation", id, error));
    }
  }

  function startResult(record: Record | Outgoing) {
    if (record.phase === "failed" && record.startError && !("creationConfirmed" in record && record.creationConfirmed)) {
      throw new Error("BOT_DELEGATION_START_FAILED");
    }
    return { taskId: record.taskId, agentId: record.agentId, targetName: record.targetName,
      ...("hostId" in record && { hostId: record.hostId }),
      status: record.phase === "creating" ? "confirming" as const : "started" as const };
  }

  async function confirmStart(paseo: PaseoApi, record: Record) {
    try {
      await recoverRecord(paseo, record);
    } catch (error) {
      console.warn("Could not confirm Bot delegation start", record.taskId, error);
    }
  }

  return {
    identity,
    async credentialAssignment(agent: AgentIdentity, turnId: string) {
      const record = await identity(agent);
      if (!record || stopped() || record.phase !== "running" || record.result !== undefined ||
          record.turnId && record.turnId !== turnId || record.outcomes?.some(row => row.turnId === turnId)) return;
      return { botId: record.botId, taskId: record.taskId, assignmentId: record.messageId };
    },
    async memberIdentity(agent: AgentIdentity) {
      const record = await identity(agent);
      if (!record || record.result || stopped()) return;
      return { botId: record.botId, threadId: record.taskId, originHostId: record.source.serverId,
        projectId: record.projectId, memoryScopes: record.memoryScopes, grants: record.grants, sourceBotId: record.sourceBotId,
        hostId: record.receiverHostId ?? record.source.serverId, isRemote: !!record.receiverHostId };
    },
    async queryCoordinator(agent: AgentIdentity, query: unknown) {
      const record = await identity(agent);
      if (!record?.receiverHostId || record.result || stopped()) throw Error("BOT_DELEGATION_NOT_FOUND");
      return channel.submit(record.taskId, query);
    },
    async exchange(taskId: string, hostId: string, state: RemoteState, handlers: QueryHandlers, send: (extra: QueryExchange) => Promise<void>) {
      if (!state.botId || state.result || stopped()) return;
      const record = await readRemote(taskId);
      if (!record || record.hostId !== hostId || record.agentId !== state.agentId || record.botId !== state.botId)
        throw Error("BOT_DELEGATION_TARGET_CHANGED");
      await respond({ teamId: "", threadId: taskId, hostId, botId: state.botId, projectId: state.projectId,
        memoryScopes: state.memoryScopes, sourceBotId: record.sourceBotId }, taskId, state.queries ?? [], handlers, send);
    },
    chatIdentity,
    async detached(agent: AgentIdentity) {
      if (!agent.background && !agent.parentAgentId && !agent.labels?.["paseo.parent-agent-id"]) return matchingDelegation(agent);
    },
    hasRecords: async () => (await files()).some((name) => name.endsWith(".json")),
    assertAcyclic,
    ancestorBots,
    recover,
    start: (paseo: PaseoApi, input: Launch) => serialized(async () => {
      const taskId = input.taskId ?? randomUUID();
      if (!taskIdPattern.test(taskId)) throw Error("BOT_DELEGATION_NOT_FOUND");
      if (input.taskId) {
        const saved = await read(taskId);
        if (saved) {
          if (saved.source.agentId !== input.source.agentId || saved.source.serverId !== input.source.serverId ||
              saved.botId !== input.botId || saved.receiverHostId !== input.receiverHostId || saved.resultKey !== input.resultKey ||
              saved.prompt !== input.prompt) throw Error("BOT_DELEGATION_TARGET_CHANGED");
          return startResult(saved);
        }
      }
      const record: Record = { ...input, taskId, agentId: randomUUID(), messageId: randomUUID(), phase: "creating" };
      await save(record);
      try {
        await launch(paseo, record);
      } catch (error) {
        record.startError = reason(error);
        await save(record);
        await confirmStart(paseo, record);
      }
      return startResult(record);
    }),
    remoteState: (paseo: PaseoApi, id: string, source: Address, key: string, extra?: QueryExchange) => serialized(async (): Promise<RemoteState> => {
      const record = await read(id);
      if (!record?.receiverHostId || !record.resultKey || record.resultKey !== key ||
          record.source.serverId !== source.serverId || record.source.agentId !== source.agentId) {
        throw new Error("BOT_DELEGATION_NOT_FOUND");
      }
      if (record.phase === "creating") await confirmStart(paseo, record);
      const { phase, agentId, result, startError } = record;
      if (!result && extra?.refresh) {
        record.grants = extra.grants;
        await save(record);
      }
      if (!result && extra?.answers) channel.receive(id, extra.answers);
      const queries = channel.requests(id);
      return { phase, agentId, result, startError,
        ...(!result && extra && { botId: record.botId, projectId: record.projectId, memoryScopes: record.memoryScopes }),
        ...(queries.length && { queries }) };
    }),
    async trackRemote(source: Address, hostId: string, receipt: ReturnType<typeof startResult>, resultKey: string, botId?: string, sourceBotId?: string) {
      const { taskId, targetName, agentId, status } = receipt;
      await save({ source, hostId, taskId, targetName, agentId, resultKey, botId, sourceBotId, phase: status === "started" ? "running" : "creating" });
    },
    async pendingRemote() {
      const ids = [];
      for (const name of await files(outgoing)) {
        if (!name.endsWith(".json")) continue;
        const record = await readRemote(name.slice(0, -5));
        if (record && record.delivery !== "accepted" && record.delivery !== "unreachable") ids.push(record.taskId);
      }
      return ids;
    },
    async syncRemote(paseo: PaseoApi, id: string, fetch: (hostId: string, source: Address, key: string) => Promise<RemoteState>) {
      const current = await readRemote(id);
      if (!current || current.delivery === "accepted" || current.delivery === "unreachable") return true;
      const state = current.result ? undefined : await fetch(current.hostId, current.source, current.resultKey);
      return serialized(async () => {
        const record = await readRemote(id);
        if (!record || stopped()) return true;
        if (!record.result && state) {
          if (state.agentId !== record.agentId) throw new Error("BOT_DELEGATION_TARGET_CHANGED");
          if (state.phase !== record.phase || state.result) {
            record.phase = state.phase;
            record.result = state.result;
            record.startError = state.startError;
            if (state.result) record.delivery = "pending";
            await save(record);
          }
        }
        await deliver(paseo, record);
        return record.delivery === "accepted" || record.delivery === "unreachable";
      });
    },
    resumeStart: (paseo: PaseoApi, source: Address, id: string) => serialized(async () => {
      const record = await owned(id, source);
      if (record.phase === "creating" && !("hostId" in record)) await confirmStart(paseo, record);
      const result = startResult(record);
      if (record.phase !== "creating" && record.phase !== "running") {
        throw new Error("BOT_DELEGATION_ALREADY_FINISHED");
      }
      return result;
    }),
    async status(id: string, source: Address) {
      const record = await owned(id, source);
      return { phase: record.phase, agentId: record.agentId, ...("hostId" in record && { hostId: record.hostId }), delivery: record.delivery,
        deliveryError: record.deliveryError, startError: record.startError,
        ...(record.phase === "failed" && record.result !== undefined ? { result: record.result } : {}) };
    },
    async finish(paseo: PaseoApi, agent: AgentIdentity, turnId: string | null, outcome: Outcome) {
      const taskId = await serialized(async () => {
        const record = await identity(agent);
        if (!record || stopped()) return;
        if (record.result) {
          await deliver(paseo, record);
          return record.taskId;
        }
        const outcomes = record.outcomes ??= [];
        if (!outcomes.some((event) => event.turnId === turnId)) {
          outcomes.push({ turnId, outcome });
          await save(record);
        }
        const result = firstTurn(await timelineFromMessage(paseo.agents.ref(agent.id).timeline, record.messageId));
        const first = outcomes.find((event) => event.turnId === (result.turnId ?? turnId));
        if (!first) return;
        await complete(paseo, record, first.outcome, result);
        return record.taskId;
      });
      if (taskId) await recover(paseo, taskId);
    },
  };
}
