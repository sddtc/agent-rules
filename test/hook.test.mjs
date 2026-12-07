import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = new URL("../src/hook.mjs", import.meta.url).pathname;

function runHook(stateDir, input) {
	const out = execFileSync("node", [HOOK], {
		input: JSON.stringify(input),
		env: { ...process.env, AGENT_RULES_STATE_DIR: stateDir },
	}).toString();
	return out ? JSON.parse(out).hookSpecificOutput : null;
}

const spawn = (session, description, prompt = "Review the diff.") => ({
	session_id: session,
	hook_event_name: "PreToolUse",
	tool_name: "Agent",
	tool_input: { description, prompt, subagent_type: "general-purpose" },
});

test("a review subagent asked to do mutation testing is denied with the reason", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const out = runHook(dir, spawn("s1", "评审 PR #12", "核对：改坏代码看测试会不会变红"));
	assert.equal(out.permissionDecision, "deny");
	assert.match(out.permissionDecisionReason, /变异测试/);
});

test("a brief that forbids mutation testing is not read as asking for it", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	assert.equal(runHook(dir, spawn("s8", "Interrogate PR 288 (opus seat)", "核对 Door。也不做变异测试。")), null);
	assert.equal(runHook(dir, spawn("s8", "Interrogate PR 289 (opus seat)", "Check the Door. No mutation testing.")), null);
	const out = runHook(dir, spawn("s8", "Interrogate PR 290 (opus seat)", "不做变异测试的话至少改坏一处看测试变红"));
	assert.equal(out.permissionDecision, "deny");
});

test("a mutation tool named inside a heredoc or a quoted string is not a mutation run", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const bash = (command) => ({ session_id: "s9", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
	assert.equal(runHook(dir, bash("cat > a.mjs <<'EOF'\nconst MUT = /mutation|stryker|mutmut/;\nEOF\nnode a.mjs")), null);
	assert.equal(runHook(dir, bash('grep -E "x|stryker" notes.md')), null);
	assert.equal(runHook(dir, bash("echo 'run; stryker run'")), null);
	assert.equal(runHook(dir, bash("cd app && npx stryker run")).permissionDecision, "deny");
	assert.equal(runHook(dir, bash("cat <<EOF > x\nhi\nEOF\nmutmut run")).permissionDecision, "deny");
});

test("a review that names another review skill is denied", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const out = runHook(dir, spawn("s1", "评审 PR #12", "做法：跑 Skill `mattpocock-skills:code-review`"));
	assert.equal(out.permissionDecision, "deny");
	assert.match(out.permissionDecisionReason, /pstack:interrogate/);
});

test("the fourth review round of one PR is denied; seats spawned together count as one round", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	// Round 1 is two seats spawned at once. Later rounds need time to pass, so the test moves the
	// recorded time of the last review back ten minutes between calls.
	assert.equal(runHook(dir, spawn("s2", "Interrogate PR 7 (opus seat)")), null);
	assert.equal(runHook(dir, spawn("s2", "Interrogate PR 7 (fable seat)")), null);
	const file = join(dir, "s2.json");
	const age = () => {
		const s = JSON.parse(readFileSync(file, "utf8"));
		s.reviews["7"].lastAt -= 10 * 60 * 1000;
		execFileSync("node", ["-e", `require("fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(s))})`]);
	};
	assert.equal(JSON.parse(readFileSync(file, "utf8")).reviews["7"].rounds, 1);
	age();
	assert.equal(runHook(dir, spawn("s2", "复审 PR #7 补测试提交")), null);
	age();
	assert.equal(runHook(dir, spawn("s2", "复审 PR #7 第二轮")), null);
	age();
	const out = runHook(dir, spawn("s2", "复审 PR #7 交界处补测试"));
	assert.equal(out.permissionDecision, "deny");
	assert.match(out.permissionDecisionReason, /PR #7 已经评审了 3 轮/);
});

test("a review of a main merge-in or conflict resolution does not use up review rounds", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	for (let i = 0; i < 5; i++) assert.equal(runHook(dir, spawn("s9", "复审 PR #288 合入 main 的增量")), null);
	assert.equal(runHook(dir, spawn("s9", "复审 PR #288 冲突解决")), null);
	assert.equal(JSON.parse(readFileSync(join(dir, "s9.json"), "utf8")).reviews["288"], undefined);
});

test("a fix task that mentions review findings does not count as a review", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	for (let i = 0; i < 5; i++) assert.equal(runHook(dir, spawn(`s3`, "修复 PR #9 评审发现")), null);
});

test("Codex spawn_agent is judged like Agent using whatever strings its input carries", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const out = runHook(dir, {
		session_id: "s4",
		tool_name: "spawn_agent",
		tool_input: { message: "评审 PR #3\n请临时改坏代码，看测试会不会变红" },
	});
	assert.equal(out.permissionDecision, "deny");
});

test("Codex 0.173 spawn calls count review rounds by task_name and ignore the encrypted message", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const call = {
		session_id: "s6",
		tool_name: "collaborationspawn_agent",
		tool_input: { task_name: "review_PR_44", message: "gAAAAABrEjfaXI8Of5gvDwx2iXGlo5tO-Q0SxN2CzDku25BzfxrvyCCkC7VZDRY" },
	};
	assert.equal(runHook(dir, call), null);
	assert.equal(JSON.parse(readFileSync(join(dir, "s6.json"), "utf8")).reviews["44"].rounds, 1);
});

test("a mutation tool run as a command is denied, but its name inside a quoted argument is not", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	const bash = (command) => runHook(dir, { session_id: "s7", tool_name: "Bash", tool_input: { command } });
	assert.equal(bash("cd app && npx stryker run").permissionDecision, "deny");
	assert.equal(bash("python3 -m mutmut run").permissionDecision, "deny");
	assert.equal(bash("echo 'npx stryker run'"), null);
	assert.equal(bash("codex exec \"Run exactly this shell command: npx stryker run\""), null);
	assert.equal(bash("grep -n stryker src/core.mjs"), null);
});

test("calls outside the rules pass, and a broken input never blocks", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-rules-"));
	assert.equal(runHook(dir, { session_id: "s5", tool_name: "Bash", tool_input: { command: "pnpm test" } }), null);
	const out = execFileSync("node", [HOOK], { input: "not json", env: { ...process.env, AGENT_RULES_STATE_DIR: dir } }).toString();
	assert.equal(out, "");
});
