import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../src/hook.mjs", import.meta.url));

// A fresh state dir and user config per test. `config` is the user config file's content.
function setup(config = {}) {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const configFile = join(dir, "config.json");
	writeFileSync(configFile, JSON.stringify(config));
	const run = (input, hook = HOOK) => {
		const out = execFileSync(process.execPath, [hook], {
			input: typeof input === "string" ? input : JSON.stringify(input),
			env: { ...process.env, AGENT_RULES_STATE_DIR: join(dir, "state"), AGENT_RULES_CONFIG: configFile },
		}).toString();
		return out ? JSON.parse(out).hookSpecificOutput : null;
	};
	// Pretend every recorded review happened ten minutes earlier, so the next one is a new round.
	const age = () => {
		const file = join(dir, "state", "reviews.json");
		const reviews = JSON.parse(readFileSync(file, "utf8"));
		for (const r of Object.values(reviews)) r.lastAt -= 10 * 60 * 1000;
		writeFileSync(file, JSON.stringify(reviews));
	};
	return { dir, run, age };
}

const spawn = (session, description, { prompt = "Review the diff.", cwd } = {}) => ({
	session_id: session,
	hook_event_name: "PreToolUse",
	tool_name: "Agent",
	cwd,
	tool_input: { description, prompt, subagent_type: "general-purpose" },
});
const bash = (command) => ({ session_id: "b", tool_name: "Bash", tool_input: { command } });

for (const folder of ["with spaces", "中文"]) {
	test(`the hook enforces rules when installed under "${folder}"`, (t) => {
		const { dir, run } = setup({ maxSubagentsPerSession: 0 });
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const installed = join(realpathSync(dir), folder);
		cpSync(dirname(HOOK), installed, { recursive: true });
		const out = run(spawn("s", "Explore", { cwd: dir }), join(installed, "hook.mjs"));
		assert.equal(out?.permissionDecision, "deny");
	});
}

function gitRepo(dir) {
	const repo = join(dir, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const worktree = join(dir, "repo-worktrees", "pr-7");
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "pr-7")}\n`);
	return { repo, worktree };
}

test("the fourth review round of a PR is denied, counted across sessions and worktrees of one repo", () => {
	const { dir, run, age } = setup();
	const { repo, worktree } = gitRepo(dir);
	// Round 1 is two seats spawned together in one session.
	assert.equal(run(spawn("s1", "Review PR 7 (opus seat)", { cwd: repo })), null);
	assert.equal(run(spawn("s1", "Review PR 7 (fable seat)", { cwd: repo })), null);
	age();
	assert.equal(run(spawn("s2", "Re-review PR #7 after fixes", { cwd: worktree })), null);
	age();
	assert.equal(run(spawn("s3", "复审 PR #7 第三轮", { cwd: join(worktree) })), null);
	age();
	const out = run(spawn("s4", "Incremental review PR 7", { cwd: repo }));
	assert.equal(out.permissionDecision, "deny");
	assert.match(out.permissionDecisionReason, /PR #7 has had 3 review rounds; the limit is 3/);
	// The same PR number in another repository has its own count.
	const other = join(dir, "other");
	mkdirSync(join(other, ".git"), { recursive: true });
	assert.equal(run(spawn("s4", "Review PR 7", { cwd: other })), null);
});

test("reviews of a main merge-in and fix tasks that mention review do not use up rounds", () => {
	const { run } = setup({ maxReviewRoundsPerPr: 1 });
	for (let i = 0; i < 3; i++) assert.equal(run(spawn("s", "Review main merge into PR 303")), null);
	for (let i = 0; i < 3; i++) assert.equal(run(spawn("s", "修复 PR #9 评审发现")), null);
	for (let i = 0; i < 3; i++) assert.equal(run(spawn("s", "Fix second-pass review findings on PR 9")), null);
	assert.equal(run(spawn("s", "Review PR 303")), null);
});

test("a session that reaches its subagent limit cannot start another", () => {
	const { run } = setup({ maxSubagentsPerSession: 2 });
	assert.equal(run(spawn("s", "Explore auth module")), null);
	assert.equal(run(spawn("s", "Explore billing module")), null);
	const out = run(spawn("s", "Explore search module"));
	assert.equal(out.permissionDecision, "deny");
	assert.match(out.permissionDecisionReason, /already started 2 subagents; the limit is 2/);
	assert.equal(run(spawn("other-session", "Explore search module")), null);
});

test("a limit set to null is off, and a repo file overrides the user file", () => {
	const { dir, run } = setup({ maxSubagentsPerSession: 1 });
	const repo = join(dir, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFileSync(join(repo, ".agent-rules.json"), JSON.stringify({ maxSubagentsPerSession: null }));
	for (let i = 0; i < 5; i++) assert.equal(run(spawn("s", `Explore ${i}`, { cwd: repo })), null);
});

const NO_MUTATION = {
	patterns: [
		{ id: "no-mutation", tool: "Agent", match: "mutation[- ]?test|改坏", ignore: "(?:\\bno\\b|不做)\\s*(?:变异测试|mutation[- ]?test\\w*)", message: "No mutation testing unless the user asks." },
		{ id: "no-mutation", tool: "Bash", match: "(?:^|[;&|\\n]\\s*)(?:npx\\s+)?(?:stryker|mutmut)\\b", message: "That is a mutation testing tool." },
	],
};

test("a pattern rule denies a subagent brief, and its ignore text keeps a prohibition from matching", () => {
	const { run } = setup(NO_MUTATION);
	const out = run(spawn("s", "Review PR 12", { prompt: "Break the code temporarily and run a mutation test." }));
	assert.equal(out.permissionDecision, "deny");
	assert.match(out.permissionDecisionReason, /No mutation testing/);
	assert.equal(run(spawn("s", "Review PR 13", { prompt: "Check the Door. No mutation testing." })), null);
});

test("a Bash pattern reads only the part of the command that runs", () => {
	const { run } = setup(NO_MUTATION);
	assert.equal(run(bash("cd app && npx stryker run")).permissionDecision, "deny");
	assert.equal(run(bash("cat <<EOF > x\nhi\nEOF\nmutmut run")).permissionDecision, "deny");
	assert.equal(run(bash("cat > a.mjs <<'EOF'\nconst MUT = /mutation|stryker|mutmut/;\nEOF\nnode a.mjs")), null);
	assert.equal(run(bash('grep -E "x|stryker" notes.md')), null);
	assert.equal(run(bash("echo 'run; stryker run'")), null);
});

test("a Skill pattern reads the skill name", () => {
	const { run } = setup({ patterns: [{ id: "review-skill", tool: "Skill", match: "^(?!pstack:interrogate$).*:.*review", message: "Use pstack:interrogate for reviews." }] });
	assert.equal(run({ session_id: "s", tool_name: "Skill", tool_input: { skill: "mattpocock-skills:code-review" } }).permissionDecision, "deny");
	assert.equal(run({ session_id: "s", tool_name: "Skill", tool_input: { skill: "pstack:interrogate" } }), null);
});

test("Codex spawn calls are judged like Agent and count rounds by task_name, ignoring an encrypted message", () => {
	const { run, age } = setup({ maxReviewRoundsPerPr: 1 });
	const call = { session_id: "c", tool_name: "collaborationspawn_agent", tool_input: { task_name: "review_PR_44", message: "gAAAAABrEjfaXI8Of5gvDwx2iXGlo5tO-Q0SxN2CzDku25BzfxrvyCCkC7VZDRY" } };
	assert.equal(run(call), null);
	age();
	assert.equal(run({ ...call, tool_name: "spawn_agent" }).permissionDecision, "deny");
});

test("broken input or a broken config never blocks, and the config error is reported", () => {
	const { dir, run } = setup();
	assert.equal(run(bash("pnpm test")), null);
	assert.equal(run("not json"), null);
	const bad = join(dir, "bad.json");
	writeFileSync(bad, JSON.stringify({ patterns: [{ id: "x", tool: "Edit", match: "a", message: "m" }] }));
	const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(spawn("s", "Explore")), env: { ...process.env, AGENT_RULES_STATE_DIR: join(dir, "state"), AGENT_RULES_CONFIG: bad } });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.toString(), "");
	assert.match(r.stderr.toString(), /tool must be Agent, Bash or Skill/);
});
