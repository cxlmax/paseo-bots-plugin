import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discussion, dispatch, readyTask, publish, relatedThreads } from "../server/team-routing.ts";
import { checkoutEvidence, memberCheckout, verifyCheckout, verifyMerge } from "../server/team-project.ts";
import { queryChannel, queryResponder } from "../server/team-queries.ts";
import { installTeams } from "../server/teams.ts";
import { teamMemberId, splitTeamMember, TEAM } from "../shared/teams.ts";

const members = [
  { id: "a", name: "Developer", capabilities: ["backend", "database"], projectId: "calendar" },
  { id: "b", name: "Reviewer", skills: ["verify"], projectId: "calendar" },
  { id: "c", name: "Reviewer", skills: ["verify"], projectId: "mobile" },
].map(b => ({ ...b, color: "#83CBAC", portrait: "square" }));

test("thread suggestions stay inside the Team and project and leave ambiguous choices to the coordinator", () => {
  const sessions = ["one", "two", "unrelated"].map((main, index) => {
    const d = discussion(index === 2 ? "other-team" : "team", main);
    dispatch(d, [{ member: "a", task: "完善日历同步" }], members);
    d.bindings = { a: { projectId: index === 1 ? "mobile" : "calendar" } };
    return d;
  });
  assert.equal(relatedThreads(sessions, "team", "日历同步").length, 2);
  assert.deepEqual(relatedThreads(sessions, "team", "日历同步", "calendar").map(match => match.main), ["one"]);
  assert.deepEqual(relatedThreads(sessions, "team", "unrelated"), []);
});

test("role matching honors explicit pins, enabled Skills and project scope; invalid graphs leave no partial batch", () => {
  const d = discussion("team", "thread");
  const initial = structuredClone(d);
  for (const items of [
    [{ key: "x", task: "A" }, { key: "x", task: "B" }],
    [{ key: "x", task: "A", dependsOn: ["y"] }, { key: "y", task: "B", dependsOn: ["x"] }],
    [{ task: "A", dependsOn: ["missing"] }],
    [{ member: "a", task: "B", requires: ["verify"] }],
    [{ task: "A", projectId: "unknown" }],
  ]) {
    assert.throws(() => dispatch(d, items, members), /teamInvalid/);
    assert.deepEqual(d, initial);
  }
  const [review, change, pin] = dispatch(d, [
    { task: "Verify", dependsOn: ["change"], projectId: "calendar", requires: ["verify"] },
    { task: "Fix backend", key: "change" },
    { task: "Choose backend", member: "b" },
  ], members);
  assert.deepEqual([review.owner, change.owner, pin.owner], ["b", "a", "b"]);
  assert.equal(readyTask(d, review), false);
  assert.throws(() => publish(d, members, "b", "turn", { action: "complete", text: "early", taskId: review.id }));
  publish(d, members, "a", "turn", { action: "complete", text: "done", taskId: change.id,
    checkpoint: { summary: "implemented", verification: "unit tests pass" } });
  assert.equal(readyTask(d, review), true);
  assert.equal(change.checkpoint.verification, "unit tests pass");
  assert.deepEqual(splitTeamMember(teamMemberId("a", "peer:a", "home")), { botId: "a", hostId: "peer:a" });
  assert.equal(teamMemberId("a", "home", "home"), "a");
});

test("isolated worktrees preserve project identity, verified evidence and surface merge conflicts", async t => {
  const root = await mkdtemp(join(tmpdir(), "team-project-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const project = join(root, "source");
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  git(root, "init", "-q", "source");
  git(project, "config", "user.name", "Fixture");
  git(project, "config", "user.email", "fixture@example.org");
  git(project, "config", "commit.gpgsign", "false");
  const commit = async (cwd, text) => {
    await writeFile(join(cwd, "file.txt"), text);
    git(cwd, "add", "file.txt");
    git(cwd, "commit", "-qm", "test");
  };
  await commit(project, "base");
  const bot = { projectId: "example", projectPath: project };
  const binding = async () => ({ projectId: bot.projectId, ...await memberCheckout(bot, randomUUID(), join(root, "worktrees"), true) });
  const a = await binding(), b = await binding();
  assert.notEqual(a.cwd, b.cwd);
  await commit(a.cwd, "first change");
  await commit(b.cwd, "second change");
  assert.deepEqual((await checkoutEvidence(bot, a)).files, ["file.txt"]);
  assert.equal(git(project, "status", "--porcelain"), "");
  await assert.rejects(verifyMerge(a, b), /teamConflict/);
  await assert.rejects(verifyCheckout({ ...bot, projectId: "other" }, a), /lost/);
  git(a.cwd, "switch", "-qc", "different");
  await assert.rejects(verifyCheckout(bot, a), /lost/);
});

test("one-way query recovery correlates concurrent responses and deduplicates retries", async () => {
  const channel = queryChannel();
  const respond = queryResponder();
  const context = { teamId: "team", threadId: "thread", hostId: "peer", botId: "worker" };
  let queries = 0;
  const handlers = { answerMemberQuery: async input => {
    queries++;
    if (input.query === "denied") throw Error("ACCESS_DENIED");
    return input.query;
  } };
  const expected = Promise.allSettled([channel.submit("a", "first"), channel.submit("a", "denied")]);
  const requests = channel.requests("a");
  assert.deepEqual(channel.requests("b"), []);
  await assert.rejects(respond(context, "a", requests, handlers, async () => { throw Error("offline"); }), /offline/);
  await respond(context, "a", requests, handlers, async ({ answers }) => {
    channel.receive("b", answers);
    assert.equal(channel.requests("a").length, 2);
    channel.receive("a", answers.reverse());
  });
  const results = await expected;
  assert.equal(results[0].value, "first");
  assert.equal(results[1].reason.message, "ACCESS_DENIED");
  assert.equal(queries, 2);
});

test("a remote worker scopes receipts to the origin and delivery, resumes across restart and revokes grants on completion", async t => {
  const root = await mkdtemp(join(tmpdir(), "team-worker-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  let handler, agent;
  const sends = [];
  const provider = "future-provider";
  const p = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider, available: true }, { provider: "claude", available: true }] }),
      listModels: async () => ({ models: [{ id: "fixture" }] }),
    },
    workspaces: { ref: cwd => ({ agents: { create: async input => {
      agent = { ...input, id: input.agentId, cwd, workspaceId: cwd };
      return agent;
    } } }) },
    agents: { ref: () => ({
      refresh: async () => ({ agent }),
      send: async (text, options) => { sends.push({ text, options }); agent.activeTurn = {}; },
    }) },
  };
  const bot = { ...members[0], role: "review", memoryScopes: ["project:calendar"] };
  const boot = () => installTeams({ handle(route, fn) {
    if (route.name === "team-worker") handler = input => fn(route.input.parse(input), { paseo: p });
  } }, {
    root: Promise.resolve(root), list: async () => [bot], self: async () => "remote",
    signal: new AbortController().signal, workspace: async (_, cwd) => ({ id: cwd }),
    memberMemory: async (_, team, id, grants, cwd) => {
      assert.equal(cwd, agent.cwd);
      assert.equal(grants[0].private, "host only");
      return { tools: [], prompt: "Granted" };
    },
  });
  let api = boot();
  const route = { hostId: "remote", originHostId: "origin", teamId: "team", threadId: "thread",
    botId: "a", key: randomUUID(), deliveryId: randomUUID() };
  const submit = { ...route, op: "submit", text: "Public assignment", taskId: "task", history: "{}",
    projectId: "calendar", worktrees: true, grants: [{ scope: "project:calendar", private: "host only" }] };
  const first = await handler(submit);
  assert.equal(first.state, "accepted");
  assert.equal((await handler(submit)).binding.agentId, first.binding.agentId);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].options.sourceAgentServerId, "origin");
  const request = { agentId: agent.id, ...agent, labels: {}, tools: [], metadata: { [TEAM]: "team" } };
  await api.prepare(request, p, [], {});
  assert.equal(JSON.stringify(request).includes("host only"), false);
  api = boot();
  assert.equal((await handler({ ...route, op: "status", originHostId: "wrong" })).error, "teamInvalid");
  assert.equal((await handler({ ...route, op: "status", key: randomUUID() })).state, "missing");
  assert.equal((await api.memberIdentity(agent.id, agent.cwd)).grants[0].private, "host only");
  assert.equal((await api.memberIdentity(agent.id, agent.cwd)).hostId, route.hostId);
  assert.equal(await api.memberIdentity(agent.id, "wrong"), undefined);
  await api.before(p, agent.id, "turn-1");
  assert.deepEqual(await api.credentialAssignment(agent.id, agent.cwd, "turn-1", route.teamId),
    { botId: route.botId, taskId: submit.taskId, assignmentId: route.deliveryId });
  assert.equal(await api.credentialAssignment(agent.id, agent.cwd, "turn-2", route.teamId), undefined);
  assert.equal(await api.credentialAssignment(agent.id, agent.cwd, "turn-1", "other"), undefined);
  const query = api.queryCoordinator(agent.id, agent.cwd, { query: "first" });
  let question;
  for (let i = 0; i < 20 && !question; i++) question = (await handler({ ...route, op: "status" })).queries?.[0];
  assert.ok(question);
  await handler({ ...route, op: "status", answers: [{ id: question.id, data: "answer" }], refresh: true, grants: { new: true } });
  assert.equal(await query, "answer");
  assert.equal((await api.memberIdentity(agent.id, agent.cwd)).grants.new, true);
  bot.memoryEnabled = false;
  assert.equal((await api.memberIdentity(agent.id, agent.cwd)).grants, undefined);
  await assert.rejects(api.queryCoordinator(agent.id, agent.cwd, { scope: "project:calendar" }), /KC_DENIED/);
  bot.memoryEnabled = true;
  bot.memoryScopes = [];
  await assert.rejects(api.queryCoordinator(agent.id, agent.cwd, { scope: "project:calendar" }), /KC_DENIED/);
  bot.memoryScopes = ["project:calendar"];
  const tool = request.tools.find(t => t.name === "team_message");
  const input = { taskId: "task", action: "complete", text: "finished" };
  await tool.execute(input, { agent, paseo: p });
  await tool.execute(input, { agent, paseo: p });
  assert.equal(await api.credentialAssignment(agent.id, agent.cwd, "turn-1", route.teamId), undefined);
  await api.after(p, agent.id, "turn-1", { kind: "completed" });
  delete agent.activeTurn;
  const status = await handler({ ...route, op: "status" });
  assert.equal(status.posts.length, 1);
  assert.equal(status.state, "finished");
  assert.equal(JSON.stringify(status).includes("host only"), false);
  assert.equal(await api.memberIdentity(agent.id, agent.cwd), undefined);
  for (const i of [2, 3]) {
    const response = await handler({ ...submit, deliveryId: randomUUID(), taskId: "task-" + i });
    assert.equal(response.binding.agentId, first.binding.agentId);
    await api.before(p, agent.id, "turn-" + i);
    await api.after(p, agent.id, "turn-" + i, { kind: "completed" });
    delete agent.activeTurn;
  }
  assert.equal((await handler({ ...submit, deliveryId: randomUUID(), grants: [] })).error, "lost");
  bot.memoryEnabled = false;
  assert.equal((await handler({ ...submit, deliveryId: randomUUID() })).error, "lost");
  bot.memoryEnabled = true;
  agent.archivedAt = new Date().toISOString();
  assert.equal((await handler({ ...submit, deliveryId: randomUUID() })).error, "lost");
  delete agent.archivedAt;
  bot.agentConfig = { provider: "claude", model: "missing" };
  assert.equal((await handler({ op: "roster", hostId: "remote" })).roster[0].offline, true);
  assert.equal((await handler({ ...submit, key: randomUUID(), deliveryId: randomUUID() })).error, "teamInvalid");
  bot.agentConfig = { provider: "claude", model: "fixture" };
  assert.equal((await handler({ ...submit, deliveryId: randomUUID() })).error, "lost");
  assert.equal(sends.length, 3);
  const next = { ...submit, key: randomUUID(), deliveryId: randomUUID() };
  const replacement = await handler(next);
  assert.equal(replacement.binding.provider, "claude/fixture");
  assert.notEqual(replacement.binding.agentId, first.binding.agentId);
  delete agent.activeTurn;
  assert.equal((await handler({ ...next, op: "cancel" })).state, "canceled");
  assert.equal(await api.memberIdentity(agent.id, agent.cwd), undefined);
  assert.equal((await handler(next)).state, "canceled");
  assert.equal(sends.length, 4);
  const overlong = { ...next, deliveryId: randomUUID() };
  assert.equal((await handler(overlong)).state, "accepted");
  await api.before(p, agent.id, "context-full");
  await api.after(p, agent.id, "context-full", {
    kind: "failed", error: { code: "context_length_exceeded", message: "Session is full" },
  });
  assert.equal((await handler({ ...overlong, op: "status" })).error, "lost");
  assert.equal(await api.memberIdentity(agent.id, agent.cwd), undefined);
});

test("Team scheduling pauses new deliveries, rebuilds missing members with a checkpoint and reassigns canceled work once", async t => {
  const root = await mkdtemp(join(tmpdir(), "team-scheduler-"));
  const life = new AbortController();
  t.after(async () => {
    life.abort();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  let rpc;
  const agents = new Map();
  const deliveries = [];
  const p = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "generic", available: true }] }),
      listModels: async () => ({ models: [{ id: "fixture" }] }),
    },
    workspaces: { ref: cwd => ({ agents: { create: async input => {
      const id = input.agentId ?? randomUUID();
      const agent = { ...input, id, cwd, workspaceId: cwd, entries: [], provider: "generic", labels: {} };
      agents.set(id, agent);
      return agent;
    } } }) },
    agents: { ref: id => ({
      address: { agentId: id, serverId: "coordinator" },
      refresh: async () => {
        if (!agents.has(id)) throw Error("Agent not found: " + id);
        return { agent: agents.get(id) };
      },
      queue: { list: async () => ({ items: [] }), withdraw: async () => {} },
      timeline: {
        refetch: async () => ({ entries: agents.get(id).entries }),
        append: async item => agents.get(id).entries.push({ item }),
      },
      send: async (text, { messageId }) => {
        const agent = agents.get(id);
        const turnId = randomUUID();
        agent.activeTurn = { turnId };
        agent.entries.push({ turnId, item: { type: "user_message", clientMessageId: messageId } });
        if (agent.background) deliveries.push({ id, text, messageId, turnId });
      },
    }) },
  };
  const api = installTeams({ handle(route, fn) {
    if (route.name === "teams") rpc = input => fn(route.input.parse(input), { paseo: p });
  } }, {
    root: Promise.resolve(root), signal: life.signal, self: async () => "coordinator",
    workspace: async (_, cwd) => ({ id: cwd }), list: async () => members,
    memory: async () => ({ tools: [], prompt: "" }), cancel: async id => { delete agents.get(id).activeTurn; },
  });
  async function invoke(id, name, input) {
    const agent = agents.get(id);
    const request = { ...agent, agentId: id, reason: "resume", tools: [] };
    await api.prepare(request, p, [], { name: "starters" });
    const tool = request.tools.find(t => t.name === name);
    assert.ok(tool, name);
    return JSON.parse((await tool.execute(input, { paseo: p, agent })).text);
  }
  const { team } = await rpc({ op: "save", profile: {
    name: "Lab", instructions: "Check", members: ["a", "b"], concurrency: 1,
  } });
  const { main } = await rpc({ op: "open", id: team.id });
  const current = async () => (await rpc({ op: "history", id: team.id })).sessions.find(s => s.main === main);
  agents.get(main).activeTurn = { turnId: "plan" };
  await api.before(p, main, "plan");
  const tasks = await invoke(main, "team_dispatch", { tasks: [
    { member: "a", task: "First task" }, { member: "b", task: "Second task" },
  ] });
  delete agents.get(main).activeTurn;
  await api.after(p, main, "plan", { kind: "completed" });
  await api.recover(p, main);
  assert.equal(deliveries.length, 1);
  const first = deliveries[0];
  assert.equal((await current()).tasks[1].queued, true);
  assert.deepEqual(await rpc({ op: "pause", main }), {});
  await api.before(p, first.id, first.turnId);
  assert.equal(await api.credentialAssignment(first.id, agents.get(first.id).cwd, first.turnId, team.id), undefined);
  await invoke(first.id, "team_message", { action: "complete", text: "done", taskId: tasks[0].id });
  delete agents.get(first.id).activeTurn;
  await api.after(p, first.id, first.turnId, { kind: "completed" });
  await api.recover(p, main);
  assert.equal(deliveries.length, 1);
  assert.equal((await current()).paused, true);
  assert.equal((await rpc({ op: "resume", main })).main, main);
  assert.equal(deliveries.length, 2);
  const second = deliveries[1];
  await api.before(p, second.id, second.turnId);
  assert.deepEqual(await api.credentialAssignment(second.id, agents.get(second.id).cwd, second.turnId, team.id),
    { botId: "b", taskId: tasks[1].id, assignmentId: second.messageId });
  await invoke(second.id, "team_message", { action: "comment", text: "milestone", taskId: tasks[1].id,
    checkpoint: { summary: "controlled milestone", next: "verify file" } });
  agents.delete(second.id);
  await api.recover(p, main);
  const lost = (await current()).tasks[1];
  assert.equal(lost.state, "lost");
  const retry = { main, id: lost.id, version: lost.revision };
  assert.equal((await rpc({ ...retry, op: "retry" })).error, "teamInvalid");
  assert.deepEqual(await rpc({ ...retry, op: "rebuild" }), {});
  await api.recover(p, main);
  assert.equal(deliveries.length, 3);
  assert.notEqual(deliveries[2].id, second.id);
  assert.match(deliveries[2].text, /controlled milestone/);
  assert.equal((await current()).bindings.b.previousAgentId, second.id);
  assert.deepEqual(await rpc({ op: "stop", main }), {});
  const stopped = (await current()).tasks[1];
  assert.equal(stopped.state, "stopped");
  const transfer = { op: "retry", main, id: stopped.id, version: stopped.revision, target: "a" };
  assert.deepEqual(await rpc(transfer), {});
  assert.equal((await rpc(transfer)).error, "teamInvalid");
  await api.recover(p, main);
  assert.equal(deliveries.length, 4);
  assert.equal(deliveries[3].id, first.id);
  assert.equal(new Set(deliveries.map(d => d.messageId)).size, 4);
  const fresh = await rpc({ op: "fresh", id: team.id });
  assert.notEqual(fresh.main, main);
  agents.delete(main);
  const recovered = await rpc({ op: "resume", main });
  assert.ok(recovered.main);
  assert.notEqual(recovered.main, main);
  const history = (await rpc({ op: "history", id: team.id })).sessions;
  assert.equal(history.find(s => s.main === recovered.main).previousMain, main);
  assert.equal(history.find(s => s.main === main).closed, true);
  const restored = { ...agents.get(recovered.main), agentId: recovered.main, reason: "resume", tools: [] };
  await api.prepare(restored, p, [], { name: "starters" });
  assert.match(restored.appendSystemPrompt.join("\n"), /controlled milestone/);
  await api.before(p, fresh.main, "overlong");
  await api.after(p, fresh.main, "overlong", { kind: "failed", error: { message: "Prompt is too long" } });
  const replacement = await rpc({ op: "resume", main: fresh.main });
  assert.ok(replacement.main);
  assert.notEqual(replacement.main, fresh.main);
});
