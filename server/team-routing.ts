import { randomUUID } from "node:crypto";
import { MIN_TEAM_MEMBERS, type Checkpoint, type Face, type Post, type Progress, type Task } from "../shared/teams.ts";

export type Delivery = {
  id: string;
  taskId: string;
  to: string;
  at?: number;
  postId?: string;
  from?: string;
  text: string;
  state: "pending" | "sending" | "accepted" | "done" | "unknown" | "stopped";
  turn?: string;
  question?: string;
  remoteKey?: string;
  remoteAck?: number;
  withdrawn?: boolean;
  remoteContext?: { projectId?: string; memoryScopes?: string[] };
};
type Wake = { id: string; keys: string[]; post?: string; state: Delivery["state"]; text?: string; turn?: string };
export type Discussion = Progress & {
  posts: Post[];
  queue: Delivery[];
  wakes: Wake[];
  batch: number;
  blocked?: string;
  closed?: boolean;
  intro?: boolean;
  seen: Record<string, number>;
  reading: Record<string, number>;
  turns: Record<string, string>;
  finished: string[];
  questions: Record<string, string>;
  displayed: string[];
  paused?: boolean;
  suspended?: boolean;
  restoredContext?: string;
  selections?: Record<string, string>;
  remoteKeys?: Record<string, string>;
  previousAgents?: Record<string, string>;
  contextFull?: boolean;
};
export function contextFull(error: { code?: string; message: string }) {
  return /context_length_exceeded|context_window_exceeded|context (?:length|window) (?:was |is )?exceeded|prompt (?:is )?too long/i
    .test([error.code, error.message].join(" "));
}
export function discussion(team: string, main: string): Discussion {
  return {
    team,
    main,
    createdAt: Date.now(),
    children: {},
    tasks: [],
    batch: 0,
    posts: [],
    queue: [],
    wakes: [],
    seen: {},
    reading: {},
    turns: {},
    finished: [],
    questions: {},
    displayed: [],
    approvals: {},
    running: false,
  };
}
export function enqueue(d: Discussion, t: Task, to: string, text: string, from?: string, question?: string) {
  d.queue.push({ id: randomUUID(), at: Date.now(), taskId: t.id, to, from, text, question, state: "pending" });
}
export function historyOffset(d: Discussion, id: string, after?: number) {
  let offset = d.reading[id] ?? d.seen[id] ?? 0;
  // Publishing returns a sequence even when the last read ended one post earlier.
  // Accept that cursor only across the caller's own posts.
  if (after !== undefined && after > offset) {
    if (after > d.posts.length || d.posts.slice(offset, after).some(post => post.agentId !== id)) return;
    offset = after;
  }
  for (let i = d.posts.length - 1; i >= offset; i--) {
    if (d.posts[i].agentId !== id) return offset;
  }
  // A handoff or decision can change task state without advancing this agent's cursor.
  if (d.reading[id] !== undefined) return;
  const active = (item: Delivery | Wake) => item.state === "sending" || item.state === "accepted";
  const notified = id === d.main
    ? d.wakes.some(active)
    : d.queue.some(q => q.from && d.children[q.to] === id && active(q));
  if (notified) return offset;
}
// Paseo folds timeline items added during a main turn into the tool transcript.
export function pendingRows(d: Discussion) {
  if (d.turns[d.main]) return [];
  const displayed = new Set(d.displayed);
  return [
    ...d.queue.flatMap(({ id, at }) => at && !displayed.has(id) ? [{ id, at, kind: "member" as const }] : []),
    ...d.posts.filter(p => !p.sent).map(({ id, at }) => ({ id, at, kind: "post" as const })),
  ].sort((a, b) => a.at - b.at);
}
export type Assignment = {
  member?: string;
  task: string;
  role?: string;
  requires?: string[];
  projectId?: string;
  key?: string;
  dependsOn?: string[];
};
export type Candidate = Face & {
  capabilities?: string[];
  skills?: string[];
  projectId?: string;
  hostId?: string;
  preferredHostId?: string;
  offline?: boolean;
};
export function readyTask(d: Discussion, task: Task) {
  return task.state === "working" && (task.dependsOn ?? []).every(id =>
    d.tasks.some(t => t.id === id && t.state === "complete"));
}
export function relatedThreads(sessions: Discussion[], team: string, query: string, projectId?: string) {
  const terms = (text: string) => {
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return new Set(words.flatMap(word => /\p{Script=Han}/u.test(word) && word.length > 2
      ? [...word].slice(1).map((_, i) => word.slice(i, i + 2)) : [word]));
  };
  const wanted = terms(query);
  return sessions.filter(d => d.team === team).flatMap(d => {
    const matches = d.tasks.flatMap(task => {
      const project = d.bindings?.[task.owner]?.projectId;
      if (projectId && project !== projectId) return [];
      const words = terms([task.task, task.checkpoint?.summary, task.role].join(" "));
      const hits = [...wanted].filter(word => words.has(word)).length;
      if (!hits) return [];
      return [{ score: hits / wanted.size, main: d.main, taskId: task.id, objective: task.task.slice(0, 300),
        projectId: project, closed: !!d.closed, updated: task.checkpoint?.at ?? d.createdAt ?? 0 }];
    });
    return matches.sort((a, b) => b.score - a.score || b.updated - a.updated).slice(0, 1);
  }).sort((a, b) => b.score - a.score || b.updated - a.updated).slice(0, 5);
}
function chooseMember(item: Assignment, members: Candidate[], load: Map<string, number>) {
  const options = members.flatMap(member => {
    if (member.offline || item.member && member.id !== item.member ||
        item.projectId && item.projectId !== member.projectId) return [];
    const tags = [...(member.capabilities ?? []), ...(member.skills ?? [])].map(tag => tag.toLowerCase());
    if (item.requires?.some(tag => !tags.includes(tag.toLowerCase()))) return [];
    const content = [item.role, item.task].join(" ").toLowerCase();
    const hits = tags.filter(tag => content.includes(tag)).length;
    const score = hits * 2 + Number(!!member.preferredHostId && member.hostId === member.preferredHostId);
    return [{ id: member.id, score, load: load.get(member.id) ?? 0 }];
  });
  const selected = options.sort((a, b) => b.score - a.score || a.load - b.load || a.id.localeCompare(b.id))[0];
  if (!selected) throw Error("teamInvalid");
  load.set(selected.id, selected.load + 1);
  return selected.id;
}
export function dispatch(d: Discussion, items: Assignment[], members: Candidate[]) {
  if (members.length < MIN_TEAM_MEMBERS) throw Error("teamMembersRequired");
  if (d.closed || d.suspended || !items.length || items.some(i => !i.task.trim())) throw Error("teamInvalid");
  const keys = new Map<string, string>();
  const load = new Map<string, number>();
  for (const t of d.tasks) {
    keys.set(t.id, t.id);
    if (t.state === "working") load.set(t.owner, (load.get(t.owner) ?? 0) + 1);
  }
  const tasks = items.map((item): Task => {
    const id = randomUUID();
    if (item.key) {
      if (keys.has(item.key)) throw Error("teamInvalid");
      keys.set(item.key, id);
    }
    const owner = chooseMember(item, members, load);
    const projectId = members.find(member => member.id === owner)?.projectId;
    return {
      id, batch: d.batch + 1, owner, ...(projectId && { projectId }),
      task: item.task, role: item.role, ...(item.key && { key: item.key }),
      state: "working", requests: [], count: 0, revision: 0,
    };
  });
  for (const [index, task] of tasks.entries()) {
    const dependencies = items[index].dependsOn;
    if (!dependencies?.length) continue;
    task.dependsOn = [...new Set(dependencies.map(key => {
      const id = keys.get(key);
      if (!id) throw Error("teamInvalid");
      return id;
    }))];
  }
  // Resolve every dependency before changing the live discussion.
  const unresolved = new Set(tasks.map(t => t.id));
  while (unresolved.size) {
    const previous = unresolved.size;
    for (const t of tasks) if (!t.dependsOn?.some(id => unresolved.has(id))) unresolved.delete(t.id);
    if (previous === unresolved.size) throw Error("teamInvalid");
  }
  d.batch++;
  d.paused = false;
  d.tasks.push(...tasks);
  for (const task of tasks) enqueue(d, task, task.owner, task.task);
  return tasks;
}
export function decide(d: Discussion, post?: Post) {
  if (d.closed || d.paused) return;
  const questions = Object.values(d.questions);
  const batches = new Map<number, boolean>();
  const keys: string[] = [];
  for (const t of d.tasks) {
    batches.set(t.batch, batches.get(t.batch) !== false && t.state === "complete" && !questions.includes(t.id));
    if (!["working", "complete", "stopped"].includes(t.state))
      keys.push(t.batch + ":" + t.id + ":" + t.state + ":" + t.revision);
  }
  for (const [batch, complete] of batches) if (complete) keys.push(batch + ":summary");
  if (!keys.length && !d.wakes.length) return;
  const known = new Set<string>();
  for (const wake of d.wakes) {
    if (wake.state === "pending") {
      wake.keys = wake.keys.filter(key => keys.includes(key));
      if (!wake.keys.length) wake.state = "stopped";
    }
    for (const key of wake.keys) known.add(key);
  }
  const fresh = keys.filter(key => !known.has(key));
  if (!fresh.length) return;
  const pending = d.wakes.find(w => w.state === "pending");
  if (pending) pending.keys.push(...fresh);
  else d.wakes.push({ id: randomUUID(), keys: fresh, state: "pending", post: post?.id });
}
export function pause(d: Discussion, t: Task, state: Task["state"], reason: string) {
  t.state = state;
  t.reason = reason;
  t.revision++;
  if (state !== "uncertain") {
    for (const q of d.queue) if (q.taskId === t.id && q.state === "pending") q.state = "stopped";
    for (const [id, task] of Object.entries(d.questions)) if (task === t.id) delete d.questions[id];
  }
  decide(d);
}
export function unavailable(d: Discussion, bot: string, state: "failed" | "lost" = "failed") {
  for (const item of d.queue) if (item.to === bot && item.state !== "done") item.state = "stopped";
  delete d.approvals[d.children[bot]];
  for (const task of d.tasks) {
    if (state === "lost" && task.owner === bot && task.state === "failed" && task.reason === "teamUnfinished")
      pause(d, task, "lost", "teamInvalid");
    if (task.state !== "working") continue;
    const waiting = d.posts.some((p) => p.taskId === task.id && p.target?.id === bot && d.questions[p.id]);
    if (task.owner === bot || waiting) pause(d, task, task.owner === bot ? state : "failed", "teamInvalid");
  }
}
export type Action = {
  action: "ask" | "reply" | "comment" | "handoff" | "complete" | "escalate";
  text: string;
  taskId: string;
  reference?: string;
  target?: string;
  checkpoint?: Omit<Checkpoint, "at">;
};
export function publish(d: Discussion, members: Face[], from: string, turn: string, input: Action) {
  const { action, text, taskId, reference } = input;
  const author = members.find((m) => m.id === from);
  const question =
    action === "reply"
      ? d.posts.find((p) => p.id === reference && p.target?.id === from && Object.hasOwn(d.questions, p.id))
      : undefined;
  const t = d.tasks.find((t) => t.id === (question?.taskId ?? taskId));
  if (
    !author ||
    d.closed ||
    d.paused ||
    !text.trim() ||
    !t ||
    !readyTask(d, t) ||
    (action === "reply" ? !question : t.owner !== from)
  )
    throw Error("teamInvalid");
  const target = members.find((m) => m.id === (question?.author.id ?? input.target));
  if (action === "comment" || (action === "ask" && target && target.id !== from)) {
    const duplicate = d.posts.find(p => p.turn === turn && p.author.id === from && p.taskId === taskId &&
      p.action === action && p.text === text && (action === "comment" || p.target?.id === target?.id));
    if (duplicate) return duplicate;
  }
  const post: Post = {
    id: randomUUID(),
    seq: d.posts.length + 1,
    turn,
    author,
    agentId: d.children[from],
    at: Date.now(),
    action,
    taskId: t.id,
    role: t.role || t.task,
    text,
    reference: question?.id,
  };
  if (action === "ask" || action === "handoff") {
    if (!target || target.id === from) throw Error("teamInvalid");
    if (action === "handoff" && Object.values(d.questions).includes(t.id)) throw Error("teamPending");
    const pair = [from, target.id].sort().join("/");
    t.requests = t.requests.filter((at) => at > Date.now() - 86400000);
    if (t.requests.length >= 20 || (pair === t.pair && t.count >= 3)) {
      pause(d, t, "limit", text);
      post.action = "escalate";
    } else {
      t.requests.push(Date.now());
      t.count = t.pair === pair ? t.count + 1 : 1;
      t.pair = pair;
      post.target = target;
      if (action === "ask") d.questions[post.id] = t.id;
      enqueue(d, t, target.id, action + " " + post.id + " " + text, from, action === "ask" ? post.id : undefined);
      if (action === "handoff") t.owner = target.id;
    }
  } else if (action === "reply" && question && target) {
    delete d.questions[question.id];
    for (const delivery of d.queue)
      if (delivery.question === question.id && delivery.state === "pending") delivery.state = "stopped";
    post.target = target;
    enqueue(d, t, target.id, "reply " + question.id + " " + text, from);
  } else if (action === "complete") {
    if (Object.values(d.questions).includes(t.id)) throw Error("teamPending");
    t.state = "complete";
    for (const q of d.queue) if (q.taskId === t.id && q.state === "pending") q.state = "stopped";
  } else if (action === "escalate") {
    pause(d, t, "decision", text);
  }
  if (!question && (input.checkpoint || action !== "ask")) {
    t.checkpoint = { ...t.checkpoint, summary: text.slice(0, 4000), ...input.checkpoint, at: post.at };
  }
  const delivery = d.queue.find(q => q.at && !q.postId && q.to === from && q.taskId === t.id &&
    q.question === question?.id && ["sending", "accepted", "unknown"].includes(q.state));
  if (delivery) {
    delivery.postId = post.id;
    post.sent = true;
  }
  d.posts.push(post);
  d.latest = d.unread = post.id;
  decide(d, post);
  return post;
}
export function stop(d: Discussion) {
  d.paused = true;
  d.suspended = false;
  d.blocked = d.turns[d.main];
  for (const item of [...d.queue, ...d.wakes]) if (item.state !== "done") item.state = "stopped";
  for (const t of d.tasks) if (t.state !== "complete") t.state = "stopped";
  d.questions = {};
  d.approvals = {};
}

export function reconcile(d: Discussion, id: string, receipt: "queued" | "missing" | "finished", turn?: string) {
  const q = [...d.queue, ...d.wakes].find((x) => x.id === id);
  if (!q || q.state === "done" || q.state === "stopped" || d.paused) return;
  if (receipt !== "missing" && q.state === "unknown" && "to" in q) {
    const task = d.tasks.find((t) => t.id === q.taskId);
    if (
      task?.state === "uncertain" &&
      !d.queue.some((row) => row !== q && row.taskId === task.id && row.state === "unknown")
    ) {
      task.state = "working";
      delete task.reason;
      decide(d);
    }
  }
  if (receipt === "queued") {
    q.state = "accepted";
    return;
  }
  q.state = receipt === "missing" ? "unknown" : "done";
  if (!("to" in q)) return;
  const task = d.tasks.find((t) => t.id === q.taskId);
  if (task?.state !== "working") return;
  if (receipt === "missing") pause(d, task, "uncertain", "teamUnknown");
  else if (
    !(q.question && !d.questions[q.question]) &&
    !d.posts.some(
      (x) =>
        x.turn === (turn ?? q.turn) && x.agentId === d.children[q.to] && x.taskId === q.taskId && x.action !== "comment",
    )
  )
    pause(d, task, "decision", "teamUnfinished");
}

export function finishDelivery(d: Discussion, id: string, turn: string, receipts: string[]) {
  const row =
    id === d.main
      ? d.wakes.find((w) => receipts.includes(w.id))
      : d.queue.find((q) => d.children[q.to] === id && receipts.includes(q.id));
  if (!row || row.state === "stopped" || row.state === "done" || row.state === "pending") return;
  if (row.state === "unknown") reconcile(d, row.id, "queued");
  row.turn = turn;
  row.state = "done";
  return row;
}

export function permission(d: Discussion, id: string, requestId: string, title?: string) {
  if (d.closed || d.paused) return;
  const requests = (d.approvals[id] ??= {});
  if (title) requests[requestId] = title;
  else delete requests[requestId];
  if (!Object.keys(requests).length) delete d.approvals[id];
}
