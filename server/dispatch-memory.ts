import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createJsonStore } from "./json-file.ts";
import { queryChannel, queryResponder, type MemberContext } from "./team-queries.ts";
import type { createKnowledge } from "./knowledge.ts";
import type { createEventTasks, EventRun } from "./event-tasks.ts";

export const dispatchBinding = z.object({
  key: z.uuid(), threadId: z.uuid(), projectId: z.string().optional(), hostId: z.string().optional(),
  grants: z.unknown().optional(), sourceBotId: z.string().optional(), remote: z.boolean(),
});
export type DispatchBinding = z.infer<typeof dispatchBinding>;
type Follow = MemberContext & { key: string; runId: string };
const exchange = defineRpc({
  name: "bot-dispatch-memory",
  input: z.object({
    key: z.uuid(), runId: z.uuid(), refresh: z.boolean().optional(), grants: z.unknown().optional(),
    answers: z.array(z.object({ id: z.uuid(), data: z.unknown().optional(), error: z.string().optional() })).max(32).optional(),
  }),
  output: z.object({
    finished: z.boolean(),
    requests: z.array(z.object({ id: z.uuid(), query: z.unknown() })).max(32),
  }),
});

export function installDispatchMemory(server: PluginServerContext, root: string, signal: AbortSignal,
  events: Promise<ReturnType<typeof createEventTasks>>, knowledge: ReturnType<typeof createKnowledge>,
  forward: (host: string, method: string, input: unknown) => Promise<unknown>) {
  const outgoing = createJsonStore<Follow[]>(join(root, "dispatch-memory.json"), () => []);
  const channel = queryChannel();
  const respond = queryResponder();
  server.handle(exchange, async input => {
    const tasks = await events;
    const run = (await tasks.pending()).find(row => row.id === input.runId);
    if (!run || run.result) return { finished: true, requests: [] };
    const binding = run.dispatch?.memory;
    if (!binding?.remote || binding.key !== input.key) throw Error("KC_DENIED");
    if (input.refresh) await tasks.refreshDispatch(run.id, binding.key, input.grants);
    if (input.answers) channel.receive(run.id, input.answers);
    return { finished: false, requests: channel.requests(run.id) };
  });

  async function watch(item: Follow) {
    const { runId, key, hostId } = item;
    const invoke = (extra = {}) => forward(hostId, exchange.name, { key, runId, ...extra });
    let interval = 500;
    while (!signal.aborted) {
      await delay(interval, undefined, { signal, ref: false }).catch(() => undefined);
      if (signal.aborted) return;
      try {
        const state = exchange.output.parse(await invoke());
        if (state.finished) {
          await outgoing.mutate(rows => {
            const index = rows.findIndex(row => row.runId === runId);
            if (index >= 0) rows.splice(index, 1);
            return true;
          });
          return;
        }
        await respond(item, runId, state.requests, await knowledge, async extra => { await invoke(extra); });
        interval = 1500;
      } catch {
        interval = Math.min(15000, interval * 2);
      }
    }
  }
  void outgoing.read().then(rows => rows.forEach(row => void watch(row))).catch(() => console.warn("Dispatch memory recovery failed"));
  return {
    async track(item: Follow) {
      await outgoing.mutate(rows => { rows.push(item); return true; });
      void watch(item);
    },
    async worker(run: EventRun) {
      const binding = run.dispatch?.memory;
      if (run.result || !binding) throw Error("KC_DENIED");
      const service = await knowledge;
      const member = {
        ...binding, teamId: "", hostId: binding.hostId ?? "", botId: run.botId,
        memoryScopes: binding.remote ? undefined : await service.scopes(run.botId),
      };
      return service.worker(member, query => binding.remote ? channel.submit(run.id, query) :
        service.answerMemberQuery({ ...member, query }));
    },
  };
}
