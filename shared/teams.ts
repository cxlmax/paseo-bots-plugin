import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { botAgentConfig, teamPreview, type Bot } from "./bots.ts";

export const TEAM = "personal-assistants.team";
export const MIN_TEAM_MEMBERS = 2;
export const TEAM_ROW = "team-row";
export function teamMemberId(botId: string, hostId?: string, teamHostId?: string) {
  return hostId && hostId !== teamHostId ? "host:" + encodeURIComponent(hostId) + ":" + botId : botId;
}
export function splitTeamMember(id: string) {
  if (!id.startsWith("host:")) return { botId: id, hostId: undefined };
  const [, encoded, botId, extra] = id.split(":");
  if (!encoded || !botId || extra !== undefined) throw Error("teamInvalid");
  const hostId = decodeURIComponent(encoded);
  if (hostId.length > 160 || teamMemberId(botId, hostId) !== id) throw Error("teamInvalid");
  return { hostId, botId };
}
export const profileSchema = teamPreview.pick({ name: true, members: true }).extend({
  instructions: z.string().max(16000),
  agentConfig: botAgentConfig.nullable().optional(),
  concurrency: z.number().int().min(1).max(32).optional(),
  worktrees: z.boolean().optional(),
});
export type TeamProfile = z.infer<typeof profileSchema>;
export type Face = Pick<Bot, "id" | "name" | "color" | "portrait">;
export type Team = TeamProfile & {
  id: string;
  version: number;
  archivedAt?: string;
  memoryEnabled?: boolean;
  agentId?: string;
  firstTask?: string;
  workspace?: string;
};
export type Draft = TeamProfile & {
  id: string;
  version: number;
  agentId: string;
  botId: string;
  firstTask?: string;
  status: "pending" | "later" | "discarded" | "created";
  teamId?: string;
  missing: string[];
  changes: string[];
  published?: boolean;
};
export type Post = {
  id: string;
  seq: number;
  turn: string;
  agentId: string;
  author: Face;
  at: number;
  action: string;
  taskId: string;
  role: string;
  text: string;
  target?: Face;
  reference?: string;
  sent?: boolean;
};
export type Task = {
  id: string;
  dependsOn?: string[];
  key?: string;
  queued?: boolean;
  projectId?: string;
  checkpoint?: Checkpoint;
  batch: number;
  task: string;
  role?: string;
  owner: string;
  state: "working" | "complete" | "stopped" | "failed" | "limit" | "decision" | "lost" | "uncertain";
  reason?: string;
  requests: number[];
  pair?: string;
  count: number;
  revision: number;
};
export const checkpointSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  next: z.string().max(2000).optional(),
  branch: z.string().max(256).optional(),
  commit: z.string().max(128).optional(),
  files: z.array(z.string().max(512)).max(100).optional(),
  verification: z.string().max(3000).optional(),
  decisions: z.string().max(3000).optional(),
  questions: z.string().max(3000).optional(),
});
export type Checkpoint = z.infer<typeof checkpointSchema> & { at: number };
export type MemberBinding = {
  hostId: string;
  agentId: string;
  projectId?: string;
  branch?: string;
  cwd: string;
  provider?: string;
  providerSessionId?: string;
  workspaceId?: string;
  baseCommit?: string;
  projectRoot?: string;
  previousAgentId?: string;
};
export type Progress = {
  main: string;
  createdAt?: number;
  team: string;
  tasks: Task[];
  children: Record<string, string>;
  bindings?: Record<string, MemberBinding>;
  closed?: boolean;
  paused?: boolean;
  previousMain?: string;
  bubbles?: { id: string; taskId: string; member: string; at: number; postId?: string; inactive: boolean }[];
  approvals: Record<string, Record<string, string>>;
  latest?: string;
  unread?: string;
  running: boolean;
  uncertain?: boolean;
};
export type TeamResult = {
  teams?: Team[];
  sessions?: Progress[];
  draft?: Draft;
  team?: Team;
  main?: string;
  childHostId?: string;
  post?: Post;
  quote?: Post;
  error?: string;
};
export function validateTeam(profile: TeamProfile, bots: Pick<Bot, "id" | "archivedAt">[]) {
  const { members } = profile;
  const name = profile.name.trim(),
    instructions = profile.instructions.trim();
  if (!name) throw Error("teamNameRequired");
  if (members.length < MIN_TEAM_MEMBERS || new Set(members).size !== members.length) throw Error("teamMembersRequired");
  if (members.some((id) => !bots.some((b) => b.id === id && !b.archivedAt))) throw Error("teamInvalid");
  if (!instructions) throw Error("teamInstructionsRequired");
  return {
    name, members, instructions,
    ...(profile.agentConfig !== undefined && { agentConfig: profile.agentConfig }),
    ...(profile.concurrency !== undefined && { concurrency: profile.concurrency }),
    ...(profile.worktrees !== undefined && { worktrees: profile.worktrees }),
  };
}
export const teamRow = z.object({ kind: z.enum(["intro", "post", "draft", "member", "progress"]), id: z.string() });
export const teamInput = z.object({
  hostId: z.string().min(1).optional(),
  op: z.enum([
    "list",
    "save",
    "open",
    "history",
    "resume",
    "fresh",
    "pause",
    "archive",
    "restore",
    "draft",
    "update",
    "confirm",
    "later",
    "discard",
    "read",
    "row",
    "child",
    "stop",
    "retry",
    "rebuild",
    "prefill",
    "recheck",
  ]),
  id: z.string().optional(),
  main: z.string().optional(),
  version: z.number().optional(),
  profile: profileSchema.optional(),
  target: z.string().optional(),
  confirmed: z.boolean().optional(),
});
export function isTeamSidebarRequest({ op, id, main }: z.infer<typeof teamInput>) {
  return op === "list" || op === "history" ||
    (!!id && ["open", "fresh", "save", "archive", "restore"].includes(op)) ||
    (!!main && ["pause", "resume", "stop", "retry", "rebuild", "recheck", "child"].includes(op));
}
export const teamRpc = defineRpc({
  name: "teams",
  input: teamInput,
  output: z.custom<TeamResult>((x) => !!x && typeof x === "object"),
});
