import { createHmac } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport, fetch as transportFetch } from "#server-dependencies";
import { memory, sharedScope, type Memory } from "../shared/bots.ts";
import { proxyHttpDispatcher, proxyUrlForHttp } from "./http-proxy.ts";
import { manifest, type KnowledgeVault, type Publication } from "./knowledge-vault.ts";
import { createSerialQueue } from "./serial-queue.ts";

export const readGrant = z.object({
  scope: sharedScope, exp: z.number().int(), minSeq: z.number().int().nonnegative(),
  server: z.string(), token: z.string().optional(), sub: z.string(),
});
export type ReadGrant = z.infer<typeof readGrant>;

export function endpoint(value: string) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw Error("KC_CONFIG");
  }
  return url.href.replace(/\/(?:mcp\/?)?$/, "");
}

type Identity = { sync: string; grant: string; server: string; vault: string };

// An ordinary desktop restart has no launcher-provided credentials. Keep the
// decrypted identity in this plugin instance, outside the daemon environment.
export async function desktopIdentity(root: string) {
  if (process.platform !== "win32") return;
  const file = join(root, "knowledge-identity.dpapi");
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return;
  if (!info.isFile() || info.size > 65536) throw Error("KC_AUTH");
  try {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Security",
      "$bytes = [IO.File]::ReadAllBytes($env:PASEO_IDENTITY_FILE)",
      "$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')",
      "[Console]::OpenStandardOutput().Write($plain, 0, $plain.Length)",
    ].join("\n");
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await execCommand(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, PASEO_IDENTITY_FILE: file }, timeout: 8000,
    });
    return z.strictObject({ sync: z.string(), grant: z.string(), server: z.string(), vault: z.string() }).parse(JSON.parse(stdout));
  } catch {
    throw Error("KC_AUTH");
  }
}

export type CoordinatorIdentity = Identity | null | undefined;

export function bindIdentity(identity: CoordinatorIdentity, vault: string) {
  if (identity && resolve(identity.vault).toLowerCase() !== resolve(vault).toLowerCase()) return null;
  return identity;
}

function secrets(server: string, identity?: CoordinatorIdentity) {
  if (identity === null || (identity && endpoint(identity.server) !== endpoint(server))) throw Error("KC_AUTH");
  const sync = identity ? identity.sync : process.env.KC_SYNC_SECRET;
  const grant = identity ? identity.grant : process.env.KC_GRANT_SECRET;
  if (!sync || !grant || Buffer.byteLength(sync) < 32 || Buffer.byteLength(grant) < 32 || grant === sync) throw Error("KC_AUTH");
  return { sync, grant };
}

export function signGrant(server: string, scope: string, sub: string, minSeq: number, grantVersion: number, identity?: CoordinatorIdentity): ReadGrant {
  const exp = Math.floor(Date.now() / 1000) + 600;
  if (!server) return { server, scope, exp, sub, minSeq };
  const payload = Buffer.from(JSON.stringify({ scope, sub, exp, grantVersion })).toString("base64url");
  const token = payload + "." + createHmac("sha256", secrets(server, identity).grant).update(payload).digest("base64url");
  return { scope, server: endpoint(server), exp, sub, token, minSeq };
}

async function request(url: string | URL, init: RequestInit, signal: AbortSignal) {
  const proxied = proxyUrlForHttp(url);
  let response: Response;
  try {
    const headers = Object.fromEntries(new Headers(init.headers));
    const raw = await transportFetch(url, {
      headers, signal, method: init.method, redirect: "error", dispatcher: proxyHttpDispatcher(url),
      body: typeof init.body === "string" ? init.body : undefined,
    });
    response = new Response(raw.body as ReadableStream | null, {
      status: raw.status, headers: Object.fromEntries(raw.headers.entries()),
    });
  } catch (error) {
    if (proxied) throw Error("KC_PROXY");
    const code = ((error as Error).cause as NodeJS.ErrnoException)?.code;
    if (signal.aborted || ["ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "")) {
      throw Error("KC_OFFLINE");
    }
    throw Error("KC_CONFIG");
  }
  const { status } = response;
  if (response.ok || status === 405 || status === 409) return response;
  await response.body?.cancel();
  if (status === 401) throw Error("KC_AUTH");
  if (status === 403) throw Error("KC_DENIED");
  if (status === 407) throw Error("KC_PROXY");
  if (status === 429) throw Error("KC_RATE_LIMIT");
  if ([502, 503, 504].includes(status)) throw Error(proxied ? "KC_PROXY" : "KC_OFFLINE");
  throw Error("KC_PROTOCOL");
}

export async function syncExport(server: string, scope: string): Promise<unknown> {
  const response = await request(endpoint(server) + "/sync?scope=" + encodeURIComponent(scope) + "&export=1", {
    headers: { Authorization: "Bearer " + secrets(server).sync },
  }, AbortSignal.timeout(15000));
  if (!response.ok) throw Error("KC_PROTOCOL");
  return response.json();
}

export async function syncRequest(server: string, scope: string, event?: Publication, identity?: CoordinatorIdentity) {
  const url = endpoint(server) + "/sync" + (event ? "" : "?scope=" + encodeURIComponent(scope));
  const response = await request(url, {
    headers: { Authorization: "Bearer " + secrets(server, identity).sync, "Content-Type": "application/json" },
    method: event ? "POST" : "GET", body: event ? JSON.stringify(event) : undefined,
  }, AbortSignal.timeout(8000));
  if (response.status === 409) {
    await response.body?.cancel();
    throw Error("KC_CONFLICT");
  }
  return z.object({ scope: z.literal(scope), seq: z.number().int().nonnegative(), digest: z.string().optional() }).parse(await response.json());
}

export function createPublisher(vault: KnowledgeVault, server: string, signal: AbortSignal, identity?: CoordinatorIdentity) {
  const queue = createSerialQueue();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let error: string | undefined;
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

  async function send(scope: string, reconcile: boolean) {
    if (signal.aborted) return;
    let snapshot = await vault.snapshot(scope);
    if (reconcile) {
      const remote = await syncRequest(server, scope, undefined, identity);
      if (signal.aborted) return;
      if (remote.seq > snapshot.seq) throw Error("KC_CONFLICT");
      if (remote.seq === snapshot.seq && remote.digest === manifest(snapshot.entries)) {
        if (snapshot.pending.length) await acknowledge(scope, snapshot.seq);
        return;
      }
      if (remote.seq !== snapshot.ack || !snapshot.pending.length) {
        await vault.reset(scope);
        snapshot = await vault.snapshot(scope);
      }
    }
    for (const event of snapshot.pending) {
      if (signal.aborted) return;
      const ack = await syncRequest(server, scope, event, identity);
      if (ack.seq !== event.seq) throw Error("KC_CONFLICT");
      await acknowledge(scope, event.seq);
    }
  }

  async function acknowledge(scope: string, seq: number) {
    if (signal.aborted) return;
    await vault.mutate(scope, state => {
      signal.throwIfAborted();
      state.ack = Math.max(state.ack, seq);
      state.pending = state.pending.filter(event => event.seq > state.ack);
      state.publishedAt = new Date().toISOString();
    });
  }

  function schedule(ms = 25) {
    if (!server || signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void flush(failures > 0 || ms >= 60000), ms);
    if (typeof timer !== "number") (timer as NodeJS.Timeout).unref();
  }

  function flush(reconcile = true) {
    return queue(async () => {
      if (!server || signal.aborted) return;
      clearTimeout(timer);
      timer = undefined;
      try {
        const scopes = await vault.scopes();
        if (!scopes.length) await syncRequest(server, "knowledge:health", undefined, identity);
        for (const scope of scopes) await send(scope, reconcile);
        error = undefined;
        failures = 0;
      } catch (cause) {
        failures++;
        error = knowledgeError(cause);
      }
      if (!timer) schedule(failures ? Math.min(60000, 500 * 2 ** Math.min(failures, 7)) : 60000);
    });
  }

  return { flush, schedule, error: () => error };
}

export function knowledgeError(error: unknown) {
  return error instanceof Error && /^KC_[A-Z_]+$/.test(error.message) ? error.message : "KC_UNAVAILABLE";
}

const replicaResult = z.object({
  seq: z.number().int().nonnegative(), scope: z.string().optional(),
  error: z.string().optional(), entries: memory.array().optional(),
});
async function remoteRead(grant: ReadGrant) {
  if (!grant.token) throw Error("KC_DENIED");
  const url = endpoint(grant.server) + "/mcp";
  // The shared deadline covers CONNECT, TLS and the full MCP handshake.
  const deadline = proxyUrlForHttp(url) ? 8000 : 2500;
  const timeout = AbortSignal.timeout(deadline);
  let failure: Error | undefined;
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: "Bearer " + grant.token }, redirect: "error" },
    fetch: async (target, init) => {
      if (target.toString() !== url) throw Error("KC_DENIED");
      const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
      try {
        return await request(target, init ?? {}, signal);
      } catch (error) {
        failure = error as Error;
        throw error;
      }
    },
  });
  const client = new Client({ name: "Paseo Bots", version: "1.0.0" });
  const options = { signal: timeout, timeout: deadline + 100 };
  try {
    await client.connect(transport, options);
    const { tools } = await client.listTools(undefined, options);
    if (!tools.some(tool => tool.name === "kc_list_notes" && tool.inputSchema.type === "object")) throw Error("KC_PROTOCOL");
    const result = await client.callTool({ name: "kc_list_notes", arguments: { minSeq: grant.minSeq } }, undefined, options);
    const view = replicaResult.parse(result.structuredContent);
    if (view.error === "stale" || view.seq < grant.minSeq) throw Error("KC_STALE");
    if (result.isError || view.error || view.scope !== grant.scope || !view.entries) throw Error("KC_DENIED");
    return view.entries;
  } catch (cause) {
    if (failure) throw failure;
    if (timeout.aborted) throw Error(proxyUrlForHttp(url) ? "KC_PROXY" : "KC_OFFLINE");
    throw cause;
  } finally {
    await client.close();
  }
}

export function workerReader() {
  const outages = new Map<string, number>();
  return async (grant: ReadGrant, fallback: () => Promise<Memory[]>) => {
    if (grant.exp <= Date.now() / 1000) throw Error("KC_AUTH");
    if (!grant.server) return { route: "local" as const, entries: await fallback() };
    if ((outages.get(grant.server) ?? 0) <= Date.now()) {
      try {
        const entries = await remoteRead(grant).catch(async error => {
          if (error.message !== "KC_STALE") throw error;
          await wait(250);
          return remoteRead(grant);
        });
        outages.delete(grant.server);
        return { route: "server" as const, entries };
      } catch (error) {
        if (knowledgeError(error) !== "KC_OFFLINE") throw error;
        outages.set(grant.server, Date.now() + 1200);
      }
    }
    return { route: "fallback" as const, entries: await fallback() };
  };
}
