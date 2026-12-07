// Replay a recorded session's tool calls (main + subagents, in time order) through judge().
// Usage: node replay.mjs <session.jsonl> <session_cost.json>
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { violations, record } from "../src/core.mjs";

const [mainPath, costPath] = process.argv.slice(2);
const subDir = mainPath.replace(/\.jsonl$/, "") + "/subagents";
const costByFile = Object.fromEntries(
	JSON.parse(readFileSync(costPath, "utf8")).subagents.map((s) => [s.file, s.cost])
);

const toolUseToAgentFile = {};
for (const f of existsSync(subDir) ? readdirSync(subDir) : []) {
	if (!f.endsWith(".meta.json")) continue;
	const meta = JSON.parse(readFileSync(`${subDir}/${f}`, "utf8"));
	if (meta.toolUseId) toolUseToAgentFile[meta.toolUseId] = f.replace(".meta.json", ".jsonl");
}

function toolCalls(path, agentId) {
	const calls = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.includes('"tool_use"')) continue;
		let d;
		try { d = JSON.parse(line); } catch { continue; }
		if (d.type !== "assistant") continue;
		for (const b of d.message?.content || []) {
			if (b.type === "tool_use" && ["Agent", "Skill", "Bash"].includes(b.name)) {
				calls.push({ ts: d.timestamp, at: Date.parse(d.timestamp), id: b.id, toolName: b.name, toolInput: b.input, agentId });
			}
		}
	}
	return calls;
}

const seen = new Set();
const calls = toolCalls(mainPath, null);
for (const f of existsSync(subDir) ? readdirSync(subDir) : []) {
	if (f.endsWith(".jsonl")) calls.push(...toolCalls(`${subDir}/${f}`, f));
}
calls.sort((a, b) => (a.ts < b.ts ? -1 : 1));

const state = { reviews: {} };
const denied = [];
for (const call of calls) {
	if (seen.has(call.id)) continue;
	seen.add(call.id);
	const agentFile = call.toolName === "Agent" ? toolUseToAgentFile[call.id] : null;
	for (const v of violations(call, state)) {
		denied.push({ ...call, ...v, cost: agentFile ? costByFile[agentFile] || 0 : 0 });
	}
	// The replay counts every review that really happened, so later calls are judged on the real history.
	record(call, state);
}

const byRule = {};
for (const d of denied) {
	byRule[d.rule] ??= { count: 0, cost: 0, first: d };
	byRule[d.rule].count++;
	byRule[d.rule].cost += d.cost;
}
console.log(`replayed ${seen.size} Agent/Skill/Bash calls`);
for (const [rule, v] of Object.entries(byRule)) {
	console.log(`\n[${rule}] would deny ${v.count} calls; subagents behind them cost $${v.cost.toFixed(2)}`);
	console.log(`  first at ${v.first.ts} (${v.first.toolName}${v.first.agentId ? " in subagent" : " in main"}): ${(v.first.toolInput.description || v.first.toolInput.skill || v.first.toolInput.command || "").slice(0, 60)}`);
	console.log(`  reason: ${v.first.reason}`);
}
const maxReviews = denied.filter((d) => d.rule === "max-reviews");
console.log("\nmax-reviews denials by time:");
for (const d of maxReviews) console.log(`  ${d.ts.slice(5, 16)}  $${d.cost.toFixed(2)}  ${d.toolInput.description}`);
console.log("\nrounds per PR:", Object.entries(state.reviews).map(([pr, v]) => `#${pr}:${v.rounds}`).join(" "));
