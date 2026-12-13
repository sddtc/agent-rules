# agent-rules

Hard limits for coding agents, enforced the moment the agent acts.

`agent-rules` is a `PreToolUse` hook for **Claude Code** and **Codex**. It counts what your agent does and denies the next call once a limit is reached:

- **Review rounds per PR.** The 4th review round on PR #240 is denied, counted across sessions and across git worktrees of the same repository.
- **Subagents per session.** Claude Code removed its built-in per-session subagent cap in v2.1.224. This puts one back, with a number you choose.
- **Pattern rules** for the few things a regex can decide (a command that runs a tool you don't want, a skill you don't want used).

When a call is denied, the agent gets the reason as the tool result ("PR #240 has had 3 review rounds; the limit is 3. Stop reviewing, file the remaining findings as follow-ups, and let the user decide.") and carries on from there.

## Why

One session in a personal project spawned 85 subagents and cost $93; 60 of them were reviews, $63, and one PR got 6 review rounds. "Merge once it passes verification" had been read as "merge once every review finding is fixed."

So I wrote the limits into my delivery playbook: at most three review rounds per PR, no mutation testing unless asked. The session rewriting that playbook wrote "don't run mutation testing" into it and then ran mutation testing twice.

Written rules get loaded every session. Nothing counts them. `agent-rules replay` with the default limits on a month of sessions in my personal repos (14 sessions, 13,367 tool calls):

```
subagents per session (sessions that spawned any: 9): median 22, p90 355, max 355
max-subagents: 446 denials in 3 sessions; the denied subagents spent 1229.4M tokens
max-review-rounds: 11 denials in 3 sessions; the denied subagents spent 11.1M tokens
```

Token counts include cache reads, so they overstate cost; they show how much work ran past the limit.

## What it is not

Use the tool that already does the job:

| You want | Use |
| --- | --- |
| Never run `rm -rf`, never read `.env` | Claude Code [permission rules](https://code.claude.com/docs/en/permissions), Codex `prefix_rule` |
| "Does this plan follow my CLAUDE.md?" judged by a model | Claude Code [`prompt` hooks](https://code.claude.com/docs/en/hooks) |
| Concurrent subagents, nesting depth | Claude Code's built-in limits |
| A report after the session | session analyzers |

`agent-rules` is for limits you can count. Counting is deterministic, cheap (no model call), and works the same in Claude Code and Codex.

## Install

Requires Node 20+.

```sh
git clone https://github.com/sddtc/agent-rules ~/agent-rules
```

**Claude Code**: add to `~/.claude/settings.json` (or a project's `.claude/settings.json`):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Agent|Task|Bash|Skill",
        "hooks": [{ "type": "command", "command": "node \"$HOME/agent-rules/src/hook.mjs\"", "timeout": 10 }]
      }
    ]
  }
}
```

**Codex**: add to `~/.codex/hooks.json`, then trust it once with `/hooks`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": ".*",
        "hooks": [{ "type": "command", "command": "node \"$HOME/agent-rules/src/hook.mjs\"", "timeout": 10 }]
      }
    ]
  }
}
```

The hook fails open: a bad config or a bug lets the call through and prints the error to stderr. It never blocks your work because of itself.

## Configure

Defaults: 50 subagents per session, 3 review rounds per PR, no pattern rules. Override in `~/.config/agent-rules/config.json` (or `$AGENT_RULES_CONFIG`), and per repository in `.agent-rules.json` at the repo root. Later files win; `null` turns a limit off.

```json
{
  "maxSubagentsPerSession": 80,
  "maxReviewRoundsPerPr": 3,
  "sameRoundMinutes": 2,
  "patterns": [
    {
      "id": "no-mutation-tools",
      "tool": "Bash",
      "match": "(?:^|[;&|\\n]\\s*)(?:npx\\s+)?(?:stryker|mutmut)\\b",
      "message": "Mutation testing only when the user asks for it."
    }
  ]
}
```

- A **review round** is a subagent spawn whose description says review (or 评审 / 复审), names a PR (`PR 240`, `#240`), and does not start with fix / implement. Seats spawned within `sameRoundMinutes` of each other are one round. Reviewing a merge from main or a conflict resolution does not use up a round.
- A **pattern rule** has `tool` (`Agent`, `Bash` or `Skill`), `match`, optional `ignore`, and `message`. `Agent` rules read the subagent's description and prompt; `Bash` rules read only the part of the command that runs (heredoc bodies and quoted strings are skipped); `Skill` rules read the skill name. `ignore` is removed before matching, so "no mutation testing" in a brief doesn't trigger a rule against mutation testing.

## Replay before you trust it

```sh
node ~/agent-rules/bin/agent-rules.mjs replay --since 2026-11-01
```

Replays your recorded Claude Code sessions through your current config, oldest first, and prints how many calls each rule would have denied, sample calls, and the tokens the denied subagents actually spent. Tune the numbers until the denials are the ones you want.

## Known limits

- Codex encrypts the subagent task message, so Codex review rounds are counted from `task_name` only, and `Agent` pattern rules see only readable fields. Codex has no skill event, so `Skill` rules are Claude Code only.
- A regex can't read intent. "Break the code and watch the test fail" means mutation testing in a review and red-green TDD when writing a new test; a pattern catches both. Keep pattern rules for things a regex can actually decide.
- A user typing `/skill-name` directly bypasses `PreToolUse` in Claude Code.

## License

MIT
