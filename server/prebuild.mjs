import { build } from "esbuild";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { replaceFile } from "./replace-file.mjs";

// Limit the install-time worker without changing the daemon's environment.
process.env.GOMAXPROCS ??= "2";

// Other daemons can load this checkout while a build is in progress.
async function bundle(options) {
  const { outputFiles } = await build({ ...options, write: false });
  for (const output of outputFiles) {
    const draft = output.path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(draft, output.contents, { flag: "wx", flush: true });
      await replaceFile(draft, output.path);
    } finally {
      await rm(draft, { force: true });
    }
  }
}

await bundle({
  entryPoints: ["server/dependencies.ts"],
  outfile: "server/dependencies.js",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: true,
  external: ["zod"],
});

await bundle({
  entryPoints: ["client/dependencies.ts"],
  outfile: "client/dependencies.js",
  bundle: true,
  platform: "neutral",
  mainFields: ["module", "main"],
  target: "es2020",
  format: "esm",
  minify: true,
});
