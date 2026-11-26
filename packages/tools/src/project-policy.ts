import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, basename } from "node:path";
import { matchGlob, type ProjectPolicy, type Risk } from "@chorux/core";

const externalTools = new Set(["Bash", "Browser", "WebSearch", "WebFetch", "InstallSkill", "ConnectIntegration"]);
const workspaceWriteTools = new Set(["Write", "Edit", "NotebookEdit"]);

async function prospectivePath(path: string): Promise<string | undefined> {
  let cursor = path;
  const tail: string[] = [];
  while (true) {
    try { return join(await realpath(cursor), ...tail); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
    try {
      // An existing dangling symlink is not a safe missing path component.
      await lstat(cursor);
      return undefined;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
}

export async function projectToolDenial(
  policy: ProjectPolicy,
  cwd: string,
  tool: string,
  risk: Risk,
  input: unknown,
  mcp = false,
): Promise<string | undefined> {
  const denied = policy.deniedTools.find((pattern) => matchGlob(tool, pattern));
  if (denied) return `Project rule blocks ${tool} (${denied}).`;
  const args = input as { url?: unknown; file_path?: unknown; notebook_path?: unknown } | null;
  const maybeExternal = mcp || externalTools.has(tool) || (tool === "Screenshot" && Boolean(args?.url));
  if (!policy.externalTools && maybeExternal) return `Project rule limits external tools. ${tool} can reach external services.`;
  if (!policy.workspaceWritesOnly) return;
  if (tool === "Bash" || (mcp && risk !== "read-only") || tool === "InstallSkill") {
    return `Project rule requires writes inside the workspace. ${tool} has no enforceable workspace path.`;
  }
  if (!workspaceWriteTools.has(tool)) return;
  const file = args?.file_path ?? args?.notebook_path;
  if (typeof file !== "string") return "Project rule requires a workspace path for this write.";
  const [root, path] = await Promise.all([prospectivePath(resolve(cwd)), prospectivePath(resolve(cwd, file))]);
  if (!root || !path) return "Project rule requires a resolvable workspace path for this write.";
  const within = relative(root, path);
  if (within === ".." || within.startsWith("../") || isAbsolute(within)) {
    return "Project rule restricts writes to the workspace.";
  }
}
