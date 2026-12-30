import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { sharedScope } from "./bots.ts";

const path = z.string().trim().max(2048);
export const knowledgeConfig = z.strictObject({
  enabled: z.boolean(),
  vault: path,
  python: path,
  script: path,
  server: path,
});

const status = z.object({
  config: knowledgeConfig,
  route: z.enum(["legacy", "local", "server", "fallback", "offline"]),
  ready: z.boolean(),
  pending: z.number().int().nonnegative(),
  lastSync: z.string().optional(),
  error: z.string().optional(),
  scopes: z.array(sharedScope).optional(),
});

export const knowledgeRpc = defineRpc({
  name: "knowledge",
  input: z.strictObject({
    op: z.enum(["status", "check", "save", "sync", "grants"]),
    hostId: z.string().min(1).max(160).optional(),
    id: z.string().min(1).max(160).optional(),
    config: knowledgeConfig.optional(),
    scopes: z.array(sharedScope).max(32).optional(),
  }),
  output: status,
});

export type KnowledgeConfig = z.infer<typeof knowledgeConfig>;
export type KnowledgeStatus = z.infer<typeof status>;
