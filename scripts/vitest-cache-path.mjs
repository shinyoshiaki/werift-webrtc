import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));

/**
 * Vitest's default module cache is shared by every project in the workspace.
 * Parallel CI runners can all try to clear it after a lockfile change, so give
 * each runner a stable cache directory scoped to its working directory.
 */
export function ciVitestFsModuleCachePath() {
  if (!process.env.WERIFT_CI_PARALLEL) {
    return undefined;
  }

  const projectRoot = resolve(process.cwd());
  const project = relative(workspaceRoot, projectRoot);
  if (project === ".." || project.startsWith(`..${sep}`)) {
    throw new Error(
      `Vitest CI cache root is outside the workspace: ${projectRoot}`,
    );
  }

  return resolve(
    workspaceRoot,
    "node_modules/.vitest-cache/ci",
    project || "root",
  );
}
