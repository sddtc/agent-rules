// The repository a tool call belongs to, so review rounds for one PR add up across sessions
// and across git worktrees of the same repository.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function repoRoot(cwd) {
	if (!cwd) return null;
	let dir = resolve(cwd);
	for (;;) {
		const git = join(dir, ".git");
		if (existsSync(git)) {
			if (statSync(git).isDirectory()) return dir;
			// A worktree's .git is a file: "gitdir: /main/repo/.git/worktrees/<name>".
			const target = readFileSync(git, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
			const main = target && target.match(/^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/)?.[1];
			return main ? resolve(dir, main) : dir;
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}
