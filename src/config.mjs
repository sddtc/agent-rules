// Limits and rules come from two small JSON files, merged in this order (later wins):
//   1. built-in defaults
//   2. your user file: $AGENT_RULES_CONFIG, or ~/.config/agent-rules/config.json
//   3. the repository's .agent-rules.json (found at the repo root)
// Numbers replace earlier numbers (null turns a limit off). Pattern rules from both files apply.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULTS = {
	maxSubagentsPerSession: 50,
	maxReviewRoundsPerPr: 3,
	// Review subagents for the same PR spawned this close together are seats of one round.
	sameRoundMinutes: 2,
	patterns: [],
};

const TOOLS = new Set(["Agent", "Bash", "Skill"]);

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return {};
		throw new Error(`${path}: ${error.message}`);
	}
}

export function userConfigPath(env = process.env) {
	return env.AGENT_RULES_CONFIG || join(homedir(), ".config", "agent-rules", "config.json");
}

// A pattern rule: { id, tool: "Agent" | "Bash" | "Skill", match, ignore?, message }.
// Agent rules read the task prompt and description, Bash rules the part of the command that runs,
// Skill rules the skill name. `ignore` is removed from the text first ("no mutation testing").
export function compilePattern(rule, source) {
	const where = `${source}: pattern ${JSON.stringify(rule.id ?? "?")}`;
	if (!rule.id || !rule.match || !rule.message) throw new Error(`${where} needs id, match and message`);
	if (!TOOLS.has(rule.tool)) throw new Error(`${where}: tool must be Agent, Bash or Skill`);
	return {
		id: rule.id,
		tool: rule.tool,
		match: new RegExp(rule.match, "i"),
		ignore: rule.ignore ? new RegExp(rule.ignore, "gi") : null,
		message: rule.message,
	};
}

export function mergeConfig(...layers) {
	const config = { ...DEFAULTS, patterns: [] };
	for (const { source, data } of layers) {
		for (const key of ["maxSubagentsPerSession", "maxReviewRoundsPerPr", "sameRoundMinutes"]) {
			if (key in data) config[key] = data[key];
		}
		for (const rule of data.patterns || []) config.patterns.push(compilePattern(rule, source));
	}
	return config;
}

export function loadConfig(repoRoot, env = process.env) {
	const user = userConfigPath(env);
	const repo = repoRoot ? join(repoRoot, ".agent-rules.json") : null;
	return mergeConfig(
		{ source: user, data: readJson(user) },
		...(repo ? [{ source: repo, data: readJson(repo) }] : [])
	);
}
