export type QueryRequest = { id: string; query: unknown };
export type QueryAnswer = { id: string; data?: unknown; error?: string };
export type QueryExchange = { answers?: QueryAnswer[]; refresh?: boolean; grants?: unknown };
export type MemberContext = {
  teamId: string; threadId: string; botId: string; hostId: string; projectId?: string; memoryScopes?: string[];
  sourceBotId?: string; deliveryId?: string;
};
export type QueryHandlers = {
  answerMemberQuery?(input: MemberContext & { query: unknown }): Promise<unknown>;
  issueGrants?(input: MemberContext): Promise<unknown>;
};

// Only the origin needs a Host Route. Reads travel back on the next status
// request. Responses are kept in memory until delivery and never enter chat.
export function queryChannel() {
  const waiting = new Map<string, {
    owner: string; query: unknown; resolve(data: unknown): void; reject(error: Error): void;
  }>();
  return {
    async submit(owner: string, query: unknown) {
      if (waiting.size >= 32) throw Error("teamUnavailable");
      const key = crypto.randomUUID();
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(key);
          reject(Error("teamUnavailable"));
        }, 30000);
        waiting.set(key, { owner, query,
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); } });
      });
    },
    requests(owner: string) {
      return [...waiting].flatMap(([id, item]) => item.owner === owner ? [{ id, query: item.query }] : []);
    },
    receive(owner: string, answers: QueryAnswer[]) {
      for (const answer of answers) {
        const item = waiting.get(answer.id);
        if (item?.owner !== owner) continue;
        waiting.delete(answer.id);
        if (answer.error) item.reject(Error(answer.error));
        else item.resolve(answer.data);
      }
    },
  };
}

export function queryResponder() {
  const refreshed = new Map<string, number>();
  const answers = new Map<string, { expires: number; result: Promise<QueryAnswer> }>();
  return async (context: MemberContext, key: string, requests: QueryRequest[], handlers: QueryHandlers,
    send: (extra: QueryExchange) => Promise<void>) => {
    const now = Date.now();
    for (const [id, value] of answers) if (value.expires < now) answers.delete(id);
    for (const [id, at] of refreshed) if (now - at > 60000) refreshed.delete(id);
    const refresh = !!handlers.issueGrants && !refreshed.has(key);
    if (!refresh && !requests.length) return;
    const result = await Promise.all(requests.slice(0, 32).map(({ id, query }) => {
      const cacheId = key + ":" + id;
      const cached = answers.get(cacheId);
      if (cached) return cached.result;
      const result = (async () => {
        try {
          if (!handlers.answerMemberQuery) throw Error("teamUnavailable");
          return { id, data: await handlers.answerMemberQuery({ ...context, query }) };
        } catch (error) {
          const code = error instanceof Error && /^[A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "teamUnavailable";
          return { id, error: code };
        }
      })();
      answers.set(cacheId, { result, expires: now + 60000 });
      return result;
    }));
    const grants = refresh ? await handlers.issueGrants?.(context) : undefined;
    await send({ answers: result, refresh, grants });
    if (refresh) refreshed.set(key, now);
  };
}
