// Judge one tool call against the limits and rules, given what has already happened.
// event: { toolName, toolInput, at (ms), repo }
// state: { spawns: n, reviews: { "<repo>#<pr>": { rounds, lastAt } } }

const REVIEW_TASK = /评审|复审|审查|review|interrogate/i;
// "Fix the review findings on PR 240" mentions review but is a fix task; "Review PR 312 fix" is a review.
const WORK_TASK = /^\s*(?:修复|实现|fix|implement|address)/i;
// Reviewing what a merge from main or a conflict resolution brought in does not use up the PR's rounds.
const MERGE_IN_REVIEW = /合入\s*main|冲突|merge[- ]?in|merged? main|merge into|conflict/i;

export function prNumbers(text) {
	return [...new Set([...text.matchAll(/(?:#|(?:^|[^a-z])PR[\s_#-]*)(\d+)/gi)].map((m) => m[1]))];
}

// The PRs a subagent spawn reviews, or [] when the spawn is not a review.
export function reviewedPrs(event) {
	const description = event.toolInput?.description || "";
	return event.toolName === "Agent" && REVIEW_TASK.test(description) && !WORK_TASK.test(description) && !MERGE_IN_REVIEW.test(description)
		? prNumbers(description)
		: [];
}

// The part of a shell command that runs: heredoc bodies and quoted strings are data, not commands.
export function executableText(command) {
	return command
		.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "<<heredoc")
		.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
}

function textFor(rule, { toolName, toolInput }) {
	if (rule.tool !== toolName) return null;
	if (toolName === "Agent") return `${toolInput.description || ""}\n${toolInput.prompt || ""}`;
	if (toolName === "Bash") return executableText(toolInput.command || "");
	return toolInput.skill || "";
}

const key = (event, pr) => `${event.repo || "?"}#${pr}`;
const newRound = (prev, at, config) => !prev || at - prev.lastAt > config.sameRoundMinutes * 60 * 1000;

// Every rule the call breaks, in the order they are reported.
export function violations(event, state, config) {
	const found = [];
	if (event.toolName === "Agent") {
		const max = config.maxSubagentsPerSession;
		if (max != null && (state.spawns || 0) >= max) {
			found.push({
				rule: "max-subagents",
				reason: `This session has already started ${state.spawns} subagents; the limit is ${max}. Stop spawning, finish with what you have, and tell the user what is left.`,
			});
		}
		const limit = config.maxReviewRoundsPerPr;
		const over = limit == null ? null : reviewedPrs(event).find((pr) => {
			const prev = state.reviews[key(event, pr)];
			return prev && newRound(prev, event.at, config) && prev.rounds >= limit;
		});
		if (over) {
			found.push({
				rule: "max-review-rounds",
				reason: `PR #${over} has had ${state.reviews[key(event, over)].rounds} review rounds; the limit is ${limit}. Stop reviewing, file the remaining findings as follow-ups, and let the user decide.`,
			});
		}
	}
	for (const rule of config.patterns) {
		const text = textFor(rule, event);
		if (text != null && rule.match.test(rule.ignore ? text.replace(rule.ignore, "") : text)) {
			found.push({ rule: rule.id, reason: rule.message });
		}
	}
	return found;
}

// Count what a call that went ahead did.
export function record(event, state, config) {
	if (event.toolName !== "Agent") return;
	state.spawns = (state.spawns || 0) + 1;
	for (const pr of reviewedPrs(event)) {
		const prev = state.reviews[key(event, pr)];
		state.reviews[key(event, pr)] = { rounds: (prev?.rounds || 0) + (newRound(prev, event.at, config) ? 1 : 0), lastAt: event.at };
	}
}

// What the hook does: deny on the first broken rule, otherwise allow and count the call.
export function judge(event, state, config) {
	const [first] = violations(event, state, config);
	if (first) return { kind: "deny", ...first };
	record(event, state, config);
	return { kind: "allow" };
}
