#!/usr/bin/env node
// PreToolUse hook for Claude Code and Codex. Reads the hook JSON on stdin, judges the call
// against the session's history, and prints a deny decision when a rule is broken.
// Fails open: any error lets the call through, so a bug here never blocks work.
import { readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { judge, DEFAULT_CONFIG } from "./core.mjs";

const STATE_DIR = process.env.AGENT_RULES_STATE_DIR || join(homedir(), ".local", "state", "agent-rules");

// Codex 0.173 names the spawn tool "collaborationspawn_agent" (its docs say spawn_agent) and sends
// { task_name, message } where message is encrypted, so only task_name and readable strings are usable.
const ENCRYPTED = /^gAAAAA[\w-]{40,}={0,2}$/;

export function normalize(input) {
	const toolInput = input.tool_input ?? {};
	const toolName = /spawn_agent$/.test(input.tool_name || "") ? "Agent" : input.tool_name;
	if (toolName !== "Agent" || toolInput.prompt !== undefined) return { toolName, toolInput };
	const strings = Object.values(toolInput).filter((v) => typeof v === "string" && !ENCRYPTED.test(v));
	return {
		toolName,
		toolInput: {
			description: toolInput.description ?? toolInput.task_name ?? strings.join(" ").split("\n")[0].slice(0, 200),
			prompt: strings.join("\n"),
		},
	};
}

function loadState(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return { reviews: {} };
	}
}

function main() {
	const input = JSON.parse(readFileSync(0, "utf8"));
	const sessionId = String(input.session_id || "unknown").replace(/[^\w-]/g, "_");
	mkdirSync(STATE_DIR, { recursive: true });
	const stateFile = join(STATE_DIR, `${sessionId}.json`);
	const state = loadState(stateFile);
	const event = { ...normalize(input), agentId: input.agent_id ?? null, at: Date.now() };
	const verdict = judge(event, state, DEFAULT_CONFIG);

	const tmp = `${stateFile}.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(state));
	renameSync(tmp, stateFile);
	appendFileSync(
		join(STATE_DIR, "decisions.jsonl"),
		JSON.stringify({
			at: new Date(event.at).toISOString(),
			session: sessionId,
			cwd: input.cwd,
			agent: event.agentId,
			tool: input.tool_name,
			what: (event.toolInput.description || event.toolInput.skill || event.toolInput.command || "").slice(0, 120),
			verdict: verdict.kind,
			rule: verdict.rule,
		}) + "\n"
	);

	if (verdict.kind === "deny") {
		process.stdout.write(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: `[agent-rules] ${verdict.reason}`,
				},
			})
		);
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		main();
	} catch (error) {
		process.stderr.write(`agent-rules: ${error.message}; allowing the call\n`);
	}
	process.exit(0);
}
