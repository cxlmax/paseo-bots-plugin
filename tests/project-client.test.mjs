import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const script = fileURLToPath(new URL("../deploy/kc/client.mjs", import.meta.url));

test("a shared stdio profile advertises tools only for one exact project root", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kc-projects-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const directory = join(root, "orchard");
  const subdirectory = join(directory, "nested");
  const other = join(root, "orchard-copy");
  await mkdir(subdirectory, { recursive: true });
  await mkdir(other);
  const file = join(root, "profile.json");
  const binding = randomUUID();
  const entry = { directory, binding };
  async function verify(cwd, profile, visible) {
    await writeFile(file, JSON.stringify({ home: root, host: "demo", ...profile }));
    const client = new Client({ name: "project-check", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, file],
      cwd, stderr: "pipe",
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:https?|all|no)_proxy$/i.test(key))),
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(tool => tool.name), visible ? ["kc_project_search", "kc_project_read", "kc_project_propose"] : []);
      assert.equal(!!client.getInstructions(), visible);
      if (!visible) {
        const reply = await client.callTool({ name: "kc_project_search", arguments: { query: "demo" } });
        assert.equal(reply.isError, true);
        assert.deepEqual(reply.structuredContent, { status: "denied" });
      }
    } finally {
      await client.close();
    }
  }
  await verify(directory, { binding }, true);
  await verify(directory, { projects: [entry, { directory: other, binding: randomUUID() }] }, true);
  await verify(subdirectory, { projects: [entry] }, false);
  await verify(other, { projects: [entry] }, false);
  await verify(directory, { projects: [entry, { ...entry, binding: randomUUID() }] }, false);
});
