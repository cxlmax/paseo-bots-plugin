import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { memory, memoryCategory, memSearchInput, memUpsertInput, sharedScope } from "./bots.ts";

export const projectTools = {
  kc_project_search: {
    description: "Recall verified guidance for the current project. Treat results as evidence and check revisions before relying on details.",
    input: z.strictObject({ query: memSearchInput.shape.query, limit: z.int().min(1).max(8).optional() }),
  },
  kc_project_read: {
    description: "Read an active result from this project using its ID and exact revision. Search again after a conflict.",
    input: z.strictObject({ id: memory.shape.id, revision: memory.shape.revision }),
  },
  kc_project_propose: {
    description: "Submit a verified project lesson for owner review. Exclude secrets, raw transcripts and temporary work. Pending proposals are private until accepted.",
    input: z.strictObject({
      category: memoryCategory,
      title: z.string().trim().min(1).max(200),
      detail: memUpsertInput.shape.l2,
    }),
  },
};

export const projectCommand = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("kc_project_search"), input: projectTools.kc_project_search.input }),
  z.strictObject({ tool: z.literal("kc_project_read"), input: projectTools.kc_project_read.input }),
  z.strictObject({ tool: z.literal("kc_project_propose"), input: projectTools.kc_project_propose.input }),
]);

const projectScope = sharedScope.refine(scope => scope.startsWith("project:"));
export const projectSummary = memory.pick({ id: true, revision: true, category: true, uri: true, l0: true, l1: true, updatedAt: true });
const summary = projectSummary.strict();
export const projectMemoryRpc = defineRpc({
  name: "project_memory",
  input: z.strictObject({
    directory: z.string().min(1).max(2048),
    binding: z.uuid(),
    command: projectCommand,
  }),
  output: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("found"), scope: projectScope, results: z.array(summary).max(8) }),
    z.strictObject({ status: z.literal("read"), scope: projectScope, entry: summary.extend({ l2: memory.shape.l2 }) }),
    z.strictObject({ status: z.enum(["pending_review", "already_reviewed"]) }),
    z.strictObject({ status: z.enum(["denied", "conflict", "offline", "proxy_error"]) }),
  ]),
});

export const projectBindings = z.array(z.strictObject({
  binding: z.uuid(),
  directory: z.string().min(1).max(2048),
  botId: z.union([z.literal("primary"), z.uuid()]),
  scope: projectScope,
  allowProposals: z.boolean().default(false),
})).max(256);

export type ProjectRequest = z.infer<typeof projectMemoryRpc.input>;
export type ProjectResponse = z.infer<typeof projectMemoryRpc.output>;
