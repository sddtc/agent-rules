// Replay every recorded Claude Code session under ~/.claude/projects through violations().
// Usage: node replay-all.mjs [--since 2026-11-01] [--json]
// Prints, per rule, how many calls would have been denied, and lists sessions with any denial.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { violations, record } from "../src/core.mjs";

const args = process.argv.slice(2);
const since = Date.parse(args[args.indexOf("--since") + 1] || "1970-01-01");
const root = join(homedir(), ".claude", "projects");

function toolCalls(path, agentId) {
	const calls = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.includes('"tool_use"')) continue;
		let d;
		try { d = JSON.parse(line); } catch { continue; }
		if (d.type !== "assistant") continue;
		for (const b of d.message?.content || []) {
			if (b.type === "tool_use" && ["Agent", "Task", "Skill", "Bash"].includes(b.name)) {
				calls.push({ ts: d.timestamp, at: Date.parse(d.timestamp), id: b.id, toolName: b.name === "Task" ? "Agent" : b.name, toolInput: b.input, agentId });
			}
		}
	}
	return calls;
}

const totals = { sessions: 0, calls: 0, agentCalls: 0, reviewSpawns: 0 };
const byRule = {};
const bySession = [];
for (const project of readdirSync(root)) {
	const dir = join(root, project);
	if (!statSync(dir).isDirectory()) continue;
	for (const f of readdirSync(dir)) {
		if (!f.endsWith(".jsonl")) continue;
		const main = join(dir, f);
		if (statSync(main).mtimeMs < since) continue;
		const sub = main.replace(/\.jsonl$/, "") + "/subagents";
		const calls = toolCalls(main, null);
		for (const s of existsSync(sub) ? readdirSync(sub) : []) if (s.endsWith(".jsonl")) calls.push(...toolCalls(join(sub, s), s));
		calls.sort((a, b) => (a.ts < b.ts ? -1 : 1));
		const state = { reviews: {} };
		const seen = new Set();
		const hits = {};
		for (const c of calls) {
			if (seen.has(c.id)) continue;
			seen.add(c.id);
			totals.calls++;
			if (c.toolName === "Agent") {
				totals.agentCalls++;
				if (/评审|复审|审查|review|interrogate/i.test(c.toolInput?.description || "")) totals.reviewSpawns++;
			}
			for (const v of violations(c, state)) {
				hits[v.rule] = (hits[v.rule] || 0) + 1;
				byRule[v.rule] ??= { count: 0, sessions: new Set(), examples: [] };
				byRule[v.rule].count++;
				byRule[v.rule].sessions.add(f);
				if (byRule[v.rule].examples.length < 6) byRule[v.rule].examples.push({ project, ts: c.ts, what: (c.toolInput.description || c.toolInput.skill || c.toolInput.command || "").slice(0, 90) });
			}
			record(c, state);
		}
		totals.sessions++;
		if (Object.keys(hits).length) bySession.push({ project, session: f.slice(0, 8), first: calls[0]?.ts?.slice(0, 10), hits });
	}
}

if (args.includes("--json")) {
	console.log(JSON.stringify({ totals, byRule: Object.fromEntries(Object.entries(byRule).map(([k, v]) => [k, { ...v, sessions: v.sessions.size }])), bySession }, null, 1));
} else {
	console.log(totals);
	for (const [rule, v] of Object.entries(byRule)) {
		console.log(`\n${rule}: ${v.count} denials in ${v.sessions.size} sessions`);
		for (const e of v.examples) console.log(`  ${e.ts?.slice(0, 16)} ${e.project.replace(/^-Users-sddtc-/, "")} | ${e.what}`);
	}
	console.log("\nsessions with denials:");
	for (const s of bySession) console.log(`  ${s.first} ${s.project.replace(/^-Users-sddtc-/, "")} ${s.session} ${JSON.stringify(s.hits)}`);
}
