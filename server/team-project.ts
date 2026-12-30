import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Assistant } from "./store.ts";
import type { MemberBinding } from "../shared/teams.ts";

const run = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", ["--no-optional-locks", "-C", cwd, ...args], {
    windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024,
  });
  return stdout.trimEnd();
}

async function repository(cwd: string) {
  if (!isAbsolute(cwd)) throw Error("teamInvalid");
  const root = await realpath(cwd);
  if (await realpath(await git(root, "rev-parse", "--show-toplevel")) !== root) throw Error("teamInvalid");
  const common = await realpath(resolve(root, await git(root, "rev-parse", "--git-common-dir")));
  const branch = await git(root, "branch", "--show-current");
  const commit = await git(root, "rev-parse", "HEAD");
  return { root, common, branch, commit };
}

export async function memberCheckout(bot: Assistant, agentId: string, fallback: string, isolated: boolean) {
  if (!bot.projectPath) return { cwd: fallback };
  if (!bot.projectId || !isAbsolute(bot.projectPath)) throw Error("teamInvalid");
  const projectRoot = await realpath(bot.projectPath);
  if (!(await stat(projectRoot)).isDirectory()) throw Error("teamInvalid");
  const metadata = await lstat(join(projectRoot, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!metadata) return { cwd: projectRoot, projectRoot };
  const source = await repository(projectRoot);
  if (!isolated) return { cwd: source.root, branch: source.branch, baseCommit: source.commit, projectRoot };
  if (!/^[0-9a-f-]{36}$/.test(agentId)) throw Error("teamInvalid");
  const cwd = join(fallback, agentId);
  const branch = "bot/" + agentId;
  await git(source.root, "worktree", "add", "-b", branch, cwd, source.commit);
  return { cwd: await realpath(cwd), branch, baseCommit: source.commit, projectRoot };
}

export async function verifyCheckout(bot: Assistant, binding: MemberBinding) {
  if ((bot.projectId || undefined) !== binding.projectId || !!bot.projectPath !== !!(binding.projectRoot || binding.baseCommit))
    throw Error("lost");
  if (!bot.projectPath) return;
  if (binding.projectRoot && await realpath(bot.projectPath) !== binding.projectRoot) throw Error("lost");
  if (!binding.baseCommit) {
    if (binding.cwd !== binding.projectRoot || await realpath(binding.cwd) !== binding.cwd) throw Error("lost");
    return;
  }
  const source = await repository(bot.projectPath);
  const current = await repository(binding.cwd);
  if (source.common !== current.common || current.branch !== binding.branch || current.root !== binding.cwd)
    throw Error("lost");
  await git(current.root, "merge-base", "--is-ancestor", binding.baseCommit!, current.commit);
  const conflicts = await git(current.root, "diff", "--name-only", "--diff-filter=U");
  if (conflicts) throw Error("teamConflict");
  return { branch: current.branch, commit: current.commit };
}

export async function checkoutEvidence(bot: Assistant, binding: MemberBinding) {
  const status = await verifyCheckout(bot, binding);
  if (!status) return;
  const files = new Set<string>();
  for (const paths of [
    await git(binding.cwd, "diff", "--name-only", "-z", binding.baseCommit!, "--"),
    await git(binding.cwd, "ls-files", "-z", "--others", "--exclude-standard"),
  ]) {
    for (const file of paths.split("\0")) if (file) files.add(file);
  }
  return { ...status, files: Array.from(files).slice(0, 100) };
}

export async function verifyMerge(left: MemberBinding, right: MemberBinding) {
  if (!left.baseCommit || !right.baseCommit || left.cwd === right.cwd) return;
  const a = await repository(left.cwd);
  const b = await repository(right.cwd);
  if (a.common !== b.common) return;
  await git(a.root, "merge-tree", "--write-tree", a.commit, b.commit).catch(() => {
    throw Error("teamConflict");
  });
}
