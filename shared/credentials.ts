import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { sharedScope } from "./bots.ts";

const project = sharedScope.refine(scope => scope.startsWith("project:"));
const reference = z.string().regex(/^[0-9a-f]{32}$/).refine(value => !/^0+$/.test(value));
const check = z.enum(["https_health", "ssh_status", "database_check"]);

// A fixed purpose doubles as the approved public alias. No account, endpoint or free text.
export const credentialReference = z.strictObject({
  scope: project, ref: reference, purpose: check,
  state: z.enum(["active", "paused", "revoked"]),
});
export type CredentialReference = z.infer<typeof credentialReference>;

export const credentialInput = z.strictObject({
  scope: project,
  action: z.enum(["list", "add", "revoke", ...check.options]),
  ref: reference.optional(),
}).refine(input => (input.action === "list" || input.action === "add") === (input.ref === undefined));
export type CredentialInput = z.infer<typeof credentialInput>;

const decision = z.enum(["pending", "denied", "locked", "offline", "cancelled", "failed", "proxy_error"]);
export const credentialDecision = z.strictObject({ state: decision });
export const credentialResult = z.union([
  credentialDecision,
  z.strictObject({ state: z.literal("complete"), code: z.int().min(100).max(599).optional() }),
]);

const control = z.enum(["initialize", "add", "unlock", "lock", "devices", "sync", "rotate", "revoke", "recover", "view"]);
const input = z.strictObject({
  id: z.string().min(1).max(160),
  hostId: z.string().min(1).max(160).optional(),
  action: z.enum(["status", ...control.options]),
  ref: reference.optional(),
  scope: project.optional(),
}).refine(value => {
  const needsRef = ["rotate", "revoke", "view"].includes(value.action);
  return needsRef === (value.ref !== undefined) && (needsRef || value.action === "add") === (value.scope !== undefined);
});
export const credentialPanel = z.strictObject({
  state: z.enum(["unsupported", "uninitialized", "ready", "locked", "offline", "failed", "denied", "proxy_error"]),
  scopes: z.array(project).max(32).default([]),
  actions: z.array(control).max(control.options.length).default([]),
  references: z.array(credentialReference).max(256).default([]),
  pending: z.int().nonnegative().optional(),
  devices: z.int().nonnegative().optional(),
  rotations: z.int().nonnegative().optional(),
  lastSync: z.iso.datetime().optional(),
  audit: z.array(z.strictObject({
    at: z.iso.datetime(), action: z.enum([...check.options, ...control.options]),
    state: z.enum([...decision.options, "complete"]),
  })).max(20).default([]),
  outcome: z.enum([...decision.options, "complete"]).optional(),
});

export const credentialsRpc = defineRpc({ name: "credentials", input, output: credentialPanel });
export type CredentialPanel = z.infer<typeof credentialPanel>;
export type CredentialControl = z.infer<typeof input>;
