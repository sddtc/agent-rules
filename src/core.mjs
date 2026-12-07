// Judge one tool call against the written rules, given what this session has already done.
// event: { toolName, toolInput, agentId }   state: { reviews: { "<pr>": n } }   config below.

export const DEFAULT_CONFIG = {
	maxReviewsPerPr: 3, // one full review + one incremental review after each of the two fix-forwards Autopilot-full allows
	// Review subagents for the same PR spawned this close together are seats of one round.
	sameRoundMs: 2 * 60 * 1000,
	allowedReviewSkills: ["pstack:interrogate"],
	allowMutation: false,
};

const REVIEW_TASK = /评审|复审|审查|review|interrogate/i;
// "修复 PR #240 评审发现" mentions review but is a fix task.
const WORK_TASK = /修复|实现|fix|implement|address/i;
// A review of what merging main or resolving a conflict brought in is required by the delivery
// playbook after every merge-in, so it does not use up the PR's review rounds.
const MERGE_IN_REVIEW = /合入\s*main|冲突|merge[- ]?in|merged? main|conflict/i;
const MUTATION = /变异测试|mutation[- ]?test|改坏|stryker|mutmut|cargo[- ]mutants/i;
// "也不做变异测试" or "no mutation testing" forbids it; strip those before looking for a request.
const NEGATED_MUTATION = /(?:不做|不要做|不要|别做|别|禁止|无需|不需要|不用|不跑|不进行|\bno\b|\bdon't\b|\bdo not\b|\bwithout\b|\bskip\b)\s*(?:做|跑|进行|any\s+|run\s+|do\s+)?(?:变异测试|mutation[- ]?test\w*)/gi;

export function asksForMutation(text) {
	return MUTATION.test(text.replace(NEGATED_MUTATION, ""));
}
// Only a mutation tool run as a command counts, at the start of the command or after ; & | or a newline,
// optionally through npx/pnpm/yarn/python -m. The tool's name inside quotes or a prompt does not.
const MUTATION_COMMAND = /(?:^|[;&|\n]\s*)(?:(?:npx|pnpm(?:\s+(?:exec|dlx))?|yarn|bunx|python3?\s+-m)\s+)?(?:stryker|@stryker-mutator\/\S+|mutmut|cargo\s+mutants)\b/i;
// The part of a shell command that runs: heredoc bodies and quoted strings are data, not commands.
export function executableText(command) {
	return command
		.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "<<heredoc")
		.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
}
const SKILL_REF =/\b([a-z0-9][\w.-]*:[\w.-]*review[\w.-]*)\b/gi;

export function prNumbers(text) {
	return [...new Set([...text.matchAll(/(?:#|(?:^|[^a-z])PR[\s_#-]*)(\d+)/gi)].map((m) => m[1]))];
}

function reviewSkillsOutsideList(text, config) {
	return [...new Set([...text.matchAll(SKILL_REF)].map((m) => m[1]))].filter(
		(name) => !config.allowedReviewSkills.includes(name)
	);
}

// The PRs a review subagent spawn counts against, or [] when the call is not one.
export function reviewedPrs(event) {
	const description = event.toolInput?.description || "";
	return event.toolName === "Agent" && REVIEW_TASK.test(description) && !WORK_TASK.test(description) && !MERGE_IN_REVIEW.test(description)
		? prNumbers(description)
		: [];
}

// Every rule the call breaks, in the order the hook reports them.
export function violations(event, state, config = DEFAULT_CONFIG) {
	const { toolName, toolInput = {} } = event;
	const found = [];

	if (toolName === "Agent") {
		const description = toolInput.description || "";
		const prompt = toolInput.prompt || "";
		if (!config.allowMutation && asksForMutation(prompt)) {
			found.push(deny("no-mutation", "任务说明要求做变异测试（改坏代码看测试变红）。规则：除非用户要求，不做变异测试。删掉这一项再派。"));
		}
		const outside = reviewSkillsOutsideList(prompt, config);
		if (outside.length) {
			found.push(deny("review-skill", `任务说明指定了 ${outside.join("、")}。规则：评审用 ${config.allowedReviewSkills.join("、")}。`));
		}
		const over = reviewedPrs(event).find((pr) => state.reviews[pr] && startsNewRound(state.reviews[pr], event.at, config) && state.reviews[pr].rounds >= config.maxReviewsPerPr);
		if (over) {
			found.push(deny("max-reviews", `PR #${over} 已经评审了 ${state.reviews[over].rounds} 轮，上限是 ${config.maxReviewsPerPr} 轮。规则：到上限就停下，把剩下的发现记成后续工单，交给用户决定。如果这一轮是因为新增行为、重新设计或大幅新增的 diff 需要再做完整评审，也先停下告诉用户，由用户决定是否放行。`));
		}
	}

	if (toolName === "Skill") {
		const outside = reviewSkillsOutsideList(toolInput.skill || "", config);
		if (outside.length) {
			found.push(deny("review-skill", `调用了 ${outside[0]}。规则：评审用 ${config.allowedReviewSkills.join("、")}。`));
		}
	}

	if (toolName === "Bash" && !config.allowMutation && MUTATION_COMMAND.test(executableText(toolInput.command || ""))) {
		found.push(deny("no-mutation", "这是变异测试工具。规则：除非用户要求，不做变异测试。"));
	}

	return found;
}

// What the hook does: deny on the first broken rule, otherwise allow and count the review.
export function judge(event, state, config = DEFAULT_CONFIG) {
	const [first] = violations(event, state, config);
	if (first) return first;
	record(event, state, config);
	return { kind: "allow" };
}

// event.at is the call time in ms. A review counts as a new round unless it follows the last one within sameRoundMs.
export function record(event, state, config = DEFAULT_CONFIG) {
	for (const pr of reviewedPrs(event)) {
		const prev = state.reviews[pr];
		state.reviews[pr] = {
			rounds: (prev?.rounds || 0) + (startsNewRound(prev, event.at, config) ? 1 : 0),
			lastAt: event.at,
		};
	}
}

function startsNewRound(prev, at, config) {
	return !prev || at - prev.lastAt > config.sameRoundMs;
}

function deny(rule, reason) {
	return { kind: "deny", rule, reason };
}
