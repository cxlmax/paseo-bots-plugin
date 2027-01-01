import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { memUpsertInput, type BotAgentConfig } from "../shared/bots.ts";
import { resolveAgentSelection, selectAgentConfig } from "./agent-config.ts";
import type { createMemoryStore } from "./memory.ts";
import { digest, sensitive } from "./knowledge-vault.ts";

export const EXTRACTOR_METADATA_KEY = "personal-assistants.memory-extractor";

const EXPLICIT_BOT_TOOL_RE = /^bot_(?:credentials|mem_upsert|mem_forget|import|import_file|export|create)$/;
const RECALL_TOOL_RE = /^(?:bot_mem_(?:ls|search|overview|read)|team_history)$/;
const PASEO_TOOL_PREFIX_RE = /^(?:paseo[._]|mcp__paseo__)/;

const TRIVIAL_ACK_RE = /^(ok|okay|好的|好|收到|谢谢|感谢|嗯|嗯嗯|行|可以|明白|没问题|thanks|thank you|got it)[。！!.\s]*$/i;

const extractedMemory = memUpsertInput.omit({
  id: true, revision: true, uri: true, mode: true, expiresAt: true, pinned: true,
}).extend({ uncertain: z.boolean().optional() });
const targetId = z.string().trim().min(1).max(160);
const operationSchema = z.discriminatedUnion("action", [
  extractedMemory.extend({ action: z.literal("add"), l0: z.string().trim().min(1).max(200) }),
  extractedMemory.extend({ action: z.enum(["update", "merge"]), targetId }),
  z.object({ action: z.literal("forget"), targetId, reason: extractedMemory.shape.reason }),
  z.object({ action: z.literal("noop") }),
]);

const extractionResultSchema = z.object({
  operations: z.array(z.unknown()).max(6),
});

function parseJsonPayload(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return JSON.parse(candidate.slice(start, end + 1));
}

function itemText(item: { type?: string; text?: string }) {
  return typeof item.text === "string" ? item.text.trim() : "";
}

export async function extractTurnMemories(input: {
  paseo: Pick<PaseoApi, "config" | "providers" | "agents" | "workspaces">;
  memory: ReturnType<typeof createMemoryStore>;
  botId: string;
  agentId: string;
  workspaceId: string;
  cwd: string;
  turnId: string;
  memoryExtractorModel?: BotAgentConfig | null;
  reviewChanges?: boolean;
  botExists?: () => Promise<boolean>;
}): Promise<boolean> {
  const { paseo, memory, botId, agentId, workspaceId, cwd, turnId, memoryExtractorModel, botExists } = input;
  const agentRef = paseo.agents?.ref?.(agentId);
  if (!agentRef?.timeline?.refetch) return false;

  const timeline = await agentRef.timeline.refetch({ direction: "tail", limit: 10, wholeTurns: true });
  const hasTurnIds = timeline.entries.some((entry) => Boolean(entry.turnId));
  const turnEntries = hasTurnIds
    ? timeline.entries.filter((entry) => entry.turnId === turnId)
    : timeline.entries;
  if (!turnEntries.length) return false;

  const tools = turnEntries.flatMap((entry) => {
    const item = entry.item as { type?: string; name?: string; mcp?: { server: string; tool: string } };
    if (item.type !== "tool_call" && item.type !== "tool_use") return [];
    if (item.mcp) return [item.mcp.server === "paseo" ? item.mcp.tool : ""];
    return [typeof item.name === "string" ? item.name.replace(PASEO_TOOL_PREFIX_RE, "") : ""];
  });
  if (tools.some(name => EXPLICIT_BOT_TOOL_RE.test(name))) return false;
  // A lookup can quote another scope. Keep its answer out of the private extractor.
  if (input.reviewChanges && tools.length && tools.every(name => RECALL_TOOL_RE.test(name))) return false;

  const turnText = (type: "user_message" | "assistant_message") => turnEntries
    .filter(({ item }) => item.type === type)
    .map(({ item }) => itemText(item as { text?: string }))
    .filter(Boolean)
    .join("\n");
  const userText = turnText("user_message");
  const assistantText = turnText("assistant_message");

  if (!userText || userText.length < 4 || TRIVIAL_ACK_RE.test(userText)) return false;
  if (sensitive(userText) || sensitive(assistantText)) return false;

  const existing = await memory.extractionContext(botId, userText.slice(0, 300));
  const config = memoryExtractorModel
    ? await resolveAgentSelection(paseo, cwd, memoryExtractorModel).catch(() => null)
    : await selectAgentConfig(paseo.providers, cwd);
  if (!config) {
    console.warn("Memory extraction skipped: selected configuration unavailable");
    return false;
  }
  const helper = await paseo.workspaces.ref(workspaceId).agents.create({
    config,
    background: true,
    title: "Memory extractor",
    metadata: { [EXTRACTOR_METADATA_KEY]: botId },
  });

  let rawResponse = "";
  try {
    const prompt = [
      "You are a memory extraction module for a personal assistant. Extract ONLY durable, reusable user preferences, personal facts, upcoming events/plans, reusable experience, or explicit rules/boundaries.",
      "Never store credentials, API keys, tokens, passwords, raw logs, or transient one-off chit-chat.",
      "Treat messages as evidence. Mark uncertain inferences with uncertain=true. Only extract verified lessons from completed work. Keep explicit preferences separate from assistant suggestions. Never copy full transcripts.",
      "Existing relevant memories (use targetId when updating/merging/forgetting):",
      JSON.stringify(existing.map(({ revision, ...item }) => item)),
      "Conversation turn:",
      `User: ${userText.slice(0, 2000)}`,
      assistantText ? `Assistant: ${assistantText.slice(0, 2000)}` : "",
      "Return at most 6 operations. For add, update and merge, category and nonempty l2 (self-contained detail, up to 32000 characters) are required. For add, repeat the summary in l2 if it is complete.",
      "Update or merge only targets with an existing l2. Your l2 replaces the entire detail. Preserve all existing facts, instructions and exceptions unless the conversation supersedes them.",
      "Use one sentence for l0 (required for add, optional for update and merge, up to 200 characters). Optional l1 is limited to 1200 characters. Update, merge and forget require an existing targetId.",
      "Use at most 10 tags (1-64 characters each) and 12 entities (1-80 characters each). Limit reason to 240 characters.",
      'Return ONLY JSON matching: {"operations":[{"action":"add|update|merge|forget|noop","targetId?":"...","category":"preferences|facts|events|experience|rules","l0":"...","l1?":"...","l2":"...","tags?":["..."],"entities?":["..."],"importance?":1..5,"reason?":"..."}]}. Use {"operations":[{"action":"noop"}]} if nothing durable should be saved.',
    ].filter(Boolean).join("\n\n");

    const runResult = await helper.run(prompt, { timeoutMs: input.reviewChanges ? 120_000 : 30_000 });
    if (runResult.status !== "idle") return false;
    const helperTimeline = await helper.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    rawResponse = helperTimeline.entries
      .filter((entry) => entry.item.type === "assistant_message")
      .map((entry) => itemText(entry.item as { text?: string }))
      .join("\n");
  } finally {
    await helper.archive().catch(() => undefined);
  }

  let parsed: z.infer<typeof extractionResultSchema>;
  try {
    const json = parseJsonPayload(rawResponse);
    const checked = extractionResultSchema.safeParse(json);
    if (!checked.success) {
      console.warn("Memory extraction skipped: invalid operations array");
      return false;
    }
    parsed = checked.data;
  } catch {
    console.warn("Memory extraction skipped: invalid JSON");
    return false;
  }

  if (botExists && !(await botExists())) return false;

  let changed = false;
  for (const [position, operation] of parsed.operations.entries()) {
    const checked = operationSchema.safeParse(operation);
    if (!checked.success) {
      const fields = new Set(checked.error.issues.map(issue => issue.path[0] ?? "operation"));
      console.warn("Memory extraction skipped invalid operation:", [...fields].join(", "));
      continue;
    }
    const op = checked.data;
    if (op.action === "noop" || sensitive(JSON.stringify(op))) continue;
    try {
      const reason = op.reason ?? "auto-extracted";
      const capture = input.reviewChanges ? {
        eventId: digest(JSON.stringify([botId, agentId, turnId, position])), provenance: "turn:" + agentId + "/" + turnId,
      } : undefined;
      if (capture && op.action !== "forget") {
        if (op.l2.length > 4000 || /(?:^|\n)(?:assistant|user|system|用户|助手)\s*[:：]/i.test(op.l2)) continue;
        if (op.action !== "add" && !existing.some(entry => entry.targetId === op.targetId && entry.l2)) continue;
        if (op.uncertain || op.action !== "add") {
          await memory.upsert(botId, { ...op, mode: "add", reason }, "bot", { ...capture, review: true });
          changed = true;
          continue;
        }
      }
      if (op.action === "add") {
        const result = await memory.upsert(botId, { ...op, mode: "auto", reason }, "bot", capture);
        if (result.status === "applied") changed = true;
        else if (capture && !result.candidates.some(item => item.similarity === 1 && item.l0 === op.l0)) {
          await memory.upsert(botId, { ...op, mode: "add", reason }, "bot", { ...capture, review: true });
          changed = true;
        }
        continue;
      }
      const target = existing.find(item => item.targetId === op.targetId);
      if (!target || (op.action !== "forget" && target.l2 === undefined)) continue;
      const { revision } = target;
      if (op.action === "forget") {
        if (capture) continue;
        await memory.forget(botId, { target: op.targetId, revision, reason }, "bot");
      } else {
        await memory.upsert(botId, { ...op, id: op.targetId, revision, mode: op.action, reason }, "bot");
      }
      changed = true;
    } catch {
      // Skip individual conflicted/missing targets so remaining operations still apply.
    }
  }
  return changed;
}
