import { randomUUID } from "node:crypto";
import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import type { Memory } from "../shared/bots.ts";
import {
  credentialDecision, credentialInput, credentialPanel, credentialReference, credentialResult, credentialsRpc,
  type CredentialControl, type CredentialInput, type CredentialPanel, type CredentialReference,
} from "../shared/credentials.ts";

export type CredentialAssignment = {
  hostId: string;
  botId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  taskId: string;
  assignmentId: string;
  background: boolean;
  scope: string;
};

type Lookup = (context: AgentToolContext, scope: string) => Promise<{
  assignment: CredentialAssignment; entries: Memory[];
}>;
type Intent = Readonly<CredentialAssignment & CredentialInput & { requestId: string; revision?: number }>;
type Approval = {
  state: "approved"; requestId: string; expiresAt: number;
  execute(signal: AbortSignal): Promise<unknown>;
};

// An optional in-process host extension. The native side authenticates the task
// independently and keeps the signed grant, device identity and receipt store.
export interface CredentialHost {
  version: 1;
  review(intent: Intent, signal: AbortSignal): Promise<Approval | { state: string }>;
  panel(input: Readonly<CredentialControl>, scopes: readonly string[], signal: AbortSignal): Promise<unknown>;
  subscribe?(commit: (value: unknown, sequence: number) => Promise<boolean>, signal: AbortSignal): void;
}

export function credentialHost(server: object) {
  const host = (server as { credentialVault?: CredentialHost }).credentialVault;
  if (host?.version === 1 && typeof host.review === "function" && typeof host.panel === "function") return host;
}

function links(entries: Memory[], scope: string) {
  const found = new Map<string, { link: CredentialReference; revision: number }>();
  for (const entry of entries) {
    if (entry.archived || !entry.eventId?.startsWith("credential:")) continue;
    const link = credentialReference.parse(JSON.parse(entry.l2));
    if (link.scope !== scope || entry.eventId !== "credential:" + link.ref || found.has(link.ref) ||
        link.state === "revoked" || JSON.stringify(link) !== entry.l2) throw Error("DENIED");
    found.set(link.ref, { link, revision: entry.revision });
  }
  return found;
}

const denied = { state: "denied" } as const;
const cancelled = { state: "cancelled" } as const;

export function credentialTool(host: CredentialHost, lookup: Lookup, lifetime: AbortSignal) {
  const used = new WeakSet<Approval["execute"]>();

  async function request(value: CredentialInput, context: AgentToolContext, signal: AbortSignal) {
    if (signal.aborted) return cancelled;
    const { assignment, entries } = await lookup(context, value.scope);
    const records = links(entries, value.scope);
    if (signal.aborted) return cancelled;
    if (value.action === "list") return { references: Array.from(records.values(), row => row.link) };
    const current = value.ref ? records.get(value.ref) : undefined;
    if (value.ref && !current) return denied;
    const management = value.action === "add" || value.action === "revoke";
    if (!management && (!current || current.link.state !== "active" || value.action !== current.link.purpose)) return denied;

    const intent = Object.freeze({ ...assignment, ...value, requestId: randomUUID(),
      ...(current && { revision: current.revision }) });
    const deadline = Date.now() + 600_000;
    const review = await host.review(intent, signal);
    if (signal.aborted) return cancelled;
    if (!("execute" in review)) return credentialDecision.parse(review);
    if (management || review.state !== "approved" || review.requestId !== intent.requestId ||
        !Number.isSafeInteger(review.expiresAt) || review.expiresAt > deadline || review.expiresAt <= Date.now()) return denied;

    const fresh = await lookup(context, value.scope);
    const record = current && links(fresh.entries, value.scope).get(current.link.ref);
    if (signal.aborted) return cancelled;
    if (JSON.stringify(fresh.assignment) !== JSON.stringify(assignment) || !record || !current ||
        record.revision !== current.revision || JSON.stringify(record.link) !== JSON.stringify(current.link) ||
        review.expiresAt <= Date.now() || used.has(review.execute)) return denied;
    used.add(review.execute);
    const result = credentialResult.parse(await review.execute(signal));
    if (signal.aborted) return cancelled;
    if (result.state === "complete" && (value.action === "https_health") !== (result.code !== undefined)) return denied;
    return result;
  }

  return defineAgentTool({
    name: "bot_credentials",
    description: "For an explicit project request, list public references or request the matching fixed service check. " +
      "Use add to request protected local entry, or revoke to request device removal for a reference. " +
      "The owner selects devices and confirms in the protected window. Report pending requests as pending. " +
      "Never ask for or send secrets, account names, target addresses, commands, SQL or approvals in chat.",
    input: credentialInput,
    async execute(raw, context) {
      const signal = AbortSignal.any([lifetime, context.signal]);
      try {
        const result = await request(credentialInput.parse(raw), context, signal);
        return { structuredContent: result, text: JSON.stringify(result) };
      } catch {
        return { isError: true, text: signal.aborted ? "CREDENTIAL_CANCELLED" : "CREDENTIAL_DENIED" };
      }
    },
  });
}

export async function credentialSettings(host: CredentialHost | undefined, input: CredentialControl,
  projectScopes: string[], signal: AbortSignal): Promise<CredentialPanel> {
  if (!host) return credentialPanel.parse({ state: "unsupported" });
  const scopes = projectScopes.filter(scope => scope.startsWith("project:"));
  try {
    const control = credentialsRpc.input.parse(input);
    if (signal.aborted || (control.scope && !scopes.includes(control.scope))) return credentialPanel.parse(denied);
    const panel = credentialPanel.parse(await host.panel(Object.freeze(control), Object.freeze(scopes), signal));
    if (signal.aborted || panel.references.some(link => !scopes.includes(link.scope)) ||
        panel.scopes.some(scope => !scopes.includes(scope))) return credentialPanel.parse(denied);
    if (panel.state !== "ready") return credentialPanel.parse({
      state: panel.state, actions: panel.actions.filter(action => ["initialize", "unlock", "recover", "sync"].includes(action)),
      outcome: panel.outcome,
    });
    return panel;
  } catch {
    return credentialPanel.parse({ state: "failed" });
  }
}
