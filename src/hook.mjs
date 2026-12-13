#!/usr/bin/env node
// PreToolUse hook for Claude Code and Codex. Reads the hook JSON on stdin, judges the call against
// the limits and rules, and prints a deny decision when one is broken.
// Fails open: any error lets the call through, so a bug here never blocks work.
import { readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { judge } from "./core.mjs";
import { loadConfig } from "./config.mjs";
import { repoRoot } from "./repo.mjs";

const STATE_DIR = process.env.AGENT_RULES_STATE_DIR || join(homedir(), ".local", "state", "agent-rules");

// Codex names the spawn tool "spawn_agent" (0.173: "collaborationspawn_agent") and sends
// { task_name, message } where message may be encrypted, so only readable strings are usable.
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

function readState(file, empty) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return empty;
	}
}

function writeState(file, data) {
	const tmp = `${file}.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(data));
	renameSync(tmp, file);
}

function main() {
	const input = JSON.parse(readFileSync(0, "utf8"));
	const sessionId = String(input.session_id || "unknown").replace(/[^\w-]/g, "_");
	mkdirSync(join(STATE_DIR, "sessions"), { recursive: true });
	const sessionFile = join(STATE_DIR, "sessions", `${sessionId}.json`);
	const reviewsFile = join(STATE_DIR, "reviews.json");

	const repo = repoRoot(input.cwd);
	const config = loadConfig(repo);
	const state = { spawns: readState(sessionFile, { spawns: 0 }).spawns, reviews: readState(reviewsFile, {}) };
	const event = { ...normalize(input), at: Date.now(), repo };
	const verdict = judge(event, state, config);

	if (verdict.kind === "allow" && event.toolName === "Agent") {
		writeState(sessionFile, { spawns: state.spawns });
		writeState(reviewsFile, state.reviews);
	}
	appendFileSync(
		join(STATE_DIR, "decisions.jsonl"),
		JSON.stringify({
			at: new Date(event.at).toISOString(),
			session: sessionId,
			cwd: input.cwd,
			agent: input.agent_id ?? null,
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main();
	} catch (error) {
		process.stderr.write(`agent-rules: ${error.message}; allowing the call\n`);
	}
	process.exit(0);
}
