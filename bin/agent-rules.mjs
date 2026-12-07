#!/usr/bin/env node
// agent-rules replay [--since YYYY-MM-DD] [--projects DIR]
// Replays recorded Claude Code sessions through your current limits and rules and reports what
// would have been denied, with the tokens the denied subagents actually spent.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { violations, record } from "../src/core.mjs";
import { loadConfig } from "../src/config.mjs";
import { repoRoot } from "../src/repo.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
if (args[0] !== "replay") {
	console.log("usage: agent-rules replay [--since YYYY-MM-DD] [--projects DIR]");
	process.exit(args.length ? 1 : 0);
}
const since = Date.parse(opt("--since", "1970-01-01"));
const root = opt("--projects", join(homedir(), ".claude", "projects"));

function lines(path) {
	const out = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line) continue;
		try { out.push(JSON.parse(line)); } catch {}
	}
	return out;
}

function tokens(path) {
	let sum = 0;
	for (const d of lines(path)) {
		const u = d.type === "assistant" && d.message?.usage;
		if (u) sum += (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
	}
	return sum;
}

function toolCalls(records, file) {
	const calls = [];
	for (const d of records) {
		if (d.type !== "assistant" || !d.timestamp) continue;
		for (const b of d.message?.content || []) {
			if (b.type === "tool_use" && ["Agent", "Task", "Skill", "Bash"].includes(b.name)) {
				calls.push({ ts: d.timestamp, at: Date.parse(d.timestamp), id: b.id, cwd: d.cwd, toolName: b.name === "Task" ? "Agent" : b.name, toolInput: b.input || {}, file });
			}
		}
	}
	return calls;
}

const configs = new Map();
const configFor = (repo) => (configs.has(repo) ? configs.get(repo) : configs.set(repo, loadConfig(repo)).get(repo));
const repos = new Map();
const repoFor = (cwd) => (repos.has(cwd) ? repos.get(cwd) : repos.set(cwd, existsSync(cwd || "") ? repoRoot(cwd) : cwd).get(cwd));

// Sessions are replayed oldest first so per-PR review counts build up as they did.
const sessions = [];
for (const project of readdirSync(root)) {
	const dir = join(root, project);
	if (!statSync(dir).isDirectory()) continue;
	for (const f of readdirSync(dir)) {
		if (!f.endsWith(".jsonl")) continue;
		const main = join(dir, f);
		if (statSync(main).mtimeMs < since) continue;
		const sub = main.replace(/\.jsonl$/, "") + "/subagents";
		const calls = toolCalls(lines(main), main);
		const spawned = {};
		for (const s of existsSync(sub) ? readdirSync(sub) : []) {
			if (s.endsWith(".jsonl")) calls.push(...toolCalls(lines(join(sub, s)), join(sub, s)));
			if (s.endsWith(".meta.json")) {
				const meta = JSON.parse(readFileSync(join(sub, s), "utf8"));
				if (meta.toolUseId) spawned[meta.toolUseId] = join(sub, s.replace(".meta.json", ".jsonl"));
			}
		}
		calls.sort((a, b) => (a.ts < b.ts ? -1 : 1));
		sessions.push({ project, id: f.slice(0, 8), calls, spawned, start: calls[0]?.ts || "" });
	}
}
sessions.sort((a, b) => (a.start < b.start ? -1 : 1));

const reviews = {};
const byRule = {};
const spawnCounts = [];
let totalCalls = 0;
for (const s of sessions) {
	const state = { spawns: 0, reviews };
	const seen = new Set();
	for (const c of s.calls) {
		if (seen.has(c.id)) continue;
		seen.add(c.id);
		totalCalls++;
		const event = { ...c, repo: repoFor(c.cwd) };
		const config = configFor(event.repo);
		for (const v of violations(event, state, config)) {
			const r = (byRule[v.rule] ??= { count: 0, tokens: 0, sessions: new Set(), examples: [] });
			r.count++;
			r.sessions.add(`${s.project}/${s.id}`);
			const sub = c.toolName === "Agent" && s.spawned[c.id];
			if (sub && existsSync(sub)) r.tokens += tokens(sub);
			if (r.examples.length < 5) r.examples.push(`${c.ts.slice(0, 16)} ${s.project.replace(/^-Users-[^-]+-/, "")} | ${(c.toolInput.description || c.toolInput.skill || c.toolInput.command || "").slice(0, 70)}`);
		}
		// Count what really happened, so later calls are judged on the real history.
		record(event, state, config);
	}
	if (state.spawns) spawnCounts.push(state.spawns);
}

const pct = (p) => spawnCounts.length ? [...spawnCounts].sort((a, b) => a - b)[Math.min(spawnCounts.length - 1, Math.floor(p * spawnCounts.length))] : 0;
console.log(`${sessions.length} sessions, ${totalCalls} tool calls replayed`);
console.log(`subagents per session (sessions that spawned any: ${spawnCounts.length}): median ${pct(0.5)}, p90 ${pct(0.9)}, max ${Math.max(0, ...spawnCounts)}`);
if (!Object.keys(byRule).length) console.log("\nnothing would have been denied");
for (const [rule, r] of Object.entries(byRule)) {
	console.log(`\n${rule}: ${r.count} denials in ${r.sessions.size} sessions; the denied subagents spent ${(r.tokens / 1e6).toFixed(1)}M tokens`);
	for (const e of r.examples) console.log(`  ${e}`);
}
