// Start with the approved project as cwd. The private plugin configuration
// controls the Bot, exact project scope and whether this client may propose.
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { localDaemon } from "../../server/schedules.ts";
import { projectCommand, projectMemoryRpc, projectTools } from "../../shared/project-memory.ts";

const endpoint = z.strictObject({
  home: z.string().min(1).max(2048).refine(isAbsolute),
  host: z.string().min(1).max(160),
});
const binding = z.uuid();
const profile = z.union([
  endpoint.extend({ binding }),
  endpoint.extend({ projects: z.array(z.strictObject({
    directory: z.string().min(1).max(2048).refine(isAbsolute), binding,
  })).max(256) }),
]);

function reply(result) {
  const isError = ["denied", "offline", "proxy_error", "conflict"].includes(result.status);
  return { isError, structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
}

async function main(file) {
  if (!file || !isAbsolute(file)) throw Error("KC_CONFIG");
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 512 * 1024) throw Error("KC_CONFIG");
  const config = profile.parse(JSON.parse(await readFile(file, "utf8")));
  const directory = await realpath(process.cwd());
  const matches = "projects" in config ? config.projects.filter(row => row.directory === directory) : [config];
  const selected = matches.length === 1 ? matches[0] : undefined;
  const daemon = localDaemon(config.home);
  const server = new Server({ name: "paseo-project-memory", version: "1.0.0" }, {
    capabilities: { tools: {} },
    instructions: selected ? "Search for existing decisions before continuing project work. Check the exact revision before applying guidance. " +
      "At completion, propose only new verified lessons. The project owner reviews each proposal in Bot settings." : undefined,
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: selected ? Object.entries(projectTools).map(([name, tool]) => ({
      name, description: tool.description, inputSchema: z.toJSONSchema(tool.input, { io: "input" }),
      annotations: { readOnlyHint: name !== "kc_project_propose", destructiveHint: false, openWorldHint: false },
    })) : [],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!selected) return reply({ status: "denied" });
    const parsed = projectCommand.safeParse({ tool: params.name, input: params.arguments });
    if (!parsed.success) return reply({ status: "denied" });
    try {
      const result = await daemon(async client => {
        if (client.getLastServerInfoMessage()?.serverId !== config.host) return { status: "denied" };
        const value = await client.invokePluginRpc("personal-assistants", projectMemoryRpc.name,
          { binding: selected.binding, directory, command: parsed.data });
        return projectMemoryRpc.output.parse(value);
      });
      return reply(result);
    } catch {
      return reply({ status: "offline" });
    }
  });
  await server.connect(new StdioServerTransport());
}

main(process.argv[2]).catch(() => {
  process.stderr.write("KC_CLIENT_CONFIGURATION_ERROR\n");
  process.exitCode = 1;
});
