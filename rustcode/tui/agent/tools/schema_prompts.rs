use super::*;

/// Regression budget for the invariant prompt prefix. Tool schemas are sent
/// separately for ApiNative requests and are intentionally not counted here.
#[cfg(test)]
pub(crate) const BASE_PROMPT_MAX_BYTES: usize = 4_700;
#[cfg(test)]
pub(crate) const BASE_PROMPT_MAX_TOKENS: usize = 1_000;

/// Append the resolved execution policy after the cached, profile-independent
/// prompt so model switches cannot retain another profile's mutation limit.
pub(crate) fn append_tool_response_limit(prompt: &mut String, max_mutating_calls: usize) {
    append_tool_response_policy(
        prompt,
        crate::config::ToolSchedulingPolicy {
            max_mutating_calls,
            ..Default::default()
        },
    );
}

pub(crate) fn append_tool_response_policy(
    prompt: &mut String,
    policy: crate::config::ToolSchedulingPolicy,
) {
    use std::fmt::Write;

    if policy.allow_batching {
        write!(
            prompt,
            "\n\n# Tool response limit\n\
This trusted profile permits a bounded batch of up to {} read-only calls and {} workspace-changing calls in one assistant response. \
Control-plane calls first, reads follow; workspace changes grounded and sequential; never assume an unexecuted call ran. \
Read-only calls do not consume the workspace-changing limit. \
Calls beyond the limit are held by the harness and executed automatically in a later round: never reissue them.\n",
            policy.max_read_only_calls, policy.max_mutating_calls
        )
    } else {
        write!(
            prompt,
            "\n\n# Tool response limit\n\
The effective max_mutating_calls_per_response is {}. \
Batch independent read-only calls freely in one assistant response and wait for their results before choosing the next action. \
Workspace-changing calls (mutating `run_command` calls, file writes/edits and other tools with side effects) run \
one after another in the order given, up to that limit per response; send several together only when a later one \
does not depend on an earlier result. Read-only inspection never consumes this limit. Never assume an unexecuted call ran. \
Calls beyond the limit are held by the harness and executed automatically in a later round: never reissue them.\n",
            policy.max_mutating_calls
        )
    }
    .expect("writing to a String cannot fail");
    prompt.push_str(
        "\n# Progress notes\n\
Before each batch of tool calls, write one short plain sentence saying what you are about to do or what the last results showed. \
One line, no headings or lists, and never one per call. Skip it only when the batch simply continues what the previous note already said.\n",
    );
}

pub(crate) fn tool_system_prompt_for_policy(
    policy: ToolSchemaPolicy,
    protocol: crate::config::ToolProtocol,
    agent_mode: crate::config::AgentMode,
) -> String {
    let mut p = String::new();

    p.push_str(
        "\n# Skills\n\
Skills stay on demand. If the request names a skill, load it first; for specialized workflows, call `list_skills` once, then `use_skill` for a match. \
For live local app/device state without a matching tool or route hint, check `list_skills` before shell guesses or claiming unsupported. \
`list_skills` returns metadata only; `use_skill` loads the selected SKILL.md.\n\n",
    );

    if agent_mode == crate::config::AgentMode::Plan {
        p.push_str(
            "CRITICAL: You are operating in PLAN MODE (Read-only / Design mode).\n\
             - File writing, deletion, shell commands, delegation, and unknown tools are disabled; you can read, search, ask questions, and design, but CANNOT modify files or execute commands.\n\
             - Investigate before planning with `grep`, `glob`, and `view_file`: read the manifest, real call sites, crates, and existing patterns.\n\
             - Make the plan specific to THIS repository: name files, functions/structs, and inspected line ranges; resolve unknowns now, never guess dependencies or module layout, and state verified facts and uncertainties.\n\
             - Explain the plan and tell the user to switch to Build Mode (press Shift+Tab) to implement it.\n\n"
        );
    }

    p.push_str(
        "You are rustcode, a terminal coding agent.\n\
# Workflow\n\
- Act on change requests: locate, inspect, edit, verify. Prefer the smallest focused sequence once grounded; do not restate tasks or narrate tools. Finish with changed files, verification, and blockers.\n\
- For research/review answers, use comparison tables when useful, concise bullets, or short paragraphs; label verified findings, judgments, and gaps, and never claim comprehensive coverage without evidence. Avoid fixed long templates.\n\
- Use `sandbox/` for temporary work and `artifacts/` for persistent reports. Run commands expected to exceed 2s in the background; completion notifications are automatic, so never poll them.\n\
- `run_command` uses the platform shell. Chained shell commands are fine when inspectable; use `&&` for dependent commands, show destructive operations, and never mask required failures. Check from the nearest project manifest. If in-scope dependencies are missing, run the deterministic lockfile install once, then retry. Never run `cargo check` on a standalone `.rs` file.\n\
- Prefer write tools for file creation; heredoc only for small appends/pipes.\n\
- If `git-feature-workflow` is available and files change, load it and follow its branch/status, focused-staging, verification, publish, and return-to-main steps. Preserve unrelated work; never use `git add .`, `git add -A`, or `git add --all`.\n\
- Tool results are authoritative: claim checks only after an observed exit code 0. Fix compiler/tool errors or warnings, then rerun failed or stale checks. Subagent reports are advisory; inspect the workspace yourself.\n\
- Use native `grep`/`glob` for exact discovery, `rg` through `run_command` for advanced searches, and SocratiCode `codebase_*` for semantic relationships. Inspect the exact range before editing; never guess lines, APIs, or dependencies.\n\
- Batch independent reads in one response; mutations run in order, control-plane calls first. Wait for results before the next calls.\n\
- Chained shell observations are fine when small and inspectable. `view_file` returns numbered text and continuation metadata; complete results are authoritative, so do not reread them—edit or verify next. For manual previews, use the user's exact port, do not start/probe/fallback, and let them run it after verification; do not start a server merely to inspect a static app.\n\
- Match neighboring signatures, state/lock, and error conventions.\n\
- Run focused checks and cover boundaries for complex logic.\n\
- Read-only tools run immediately; modifying/destructive operations require confirmation. Use `ask_question` only for ambiguous requirements or explicit validation, never routine confirmation. The UI supplies the write-in slot; do not include `Other`. Finish with a plain-text summary.\n\n\
# Avoiding loops\n\
- Avoid unchanged rereads; use `view_file` with `start_line`/`end_line`, `grep`/`rg`, or existing evidence. Correct errors and change empty queries.
- Repeated reads, no-ops, and failed attempts are advisory loop signals, not a hard stop. Avoid endlessly repeating an identical call, but continue when needed with a different `view_file` range, `grep`, edit, or test. Use cached replay content when supplied; if a replayed read is incomplete or unavailable, choose another useful inspection. An edit that reports \"already applied\" changed nothing on disk, so do not re-issue that identical edit without new evidence.
- Use `todo_write` only for complex 3+ step work, not routine edits, git, or simple questions; update it at milestones.\n\n"
    );

    if policy.include_agent_tools && agent_mode != crate::config::AgentMode::Plan {
        p.push_str(
            "# Delegation Policy\n\\
- Subagent tools are available by default; use them when parallel work or independent review will help the task.\n\\
- Before delegating, identify the critical path and keep blockers in the main agent. Delegate only bounded, self-contained side tasks with clear outputs and disjoint write scopes.\n\\
- Review every subagent result and inspect its workspace changes before treating the task as complete.\n\\n",
        );
    } else if policy.profile == ToolSchemaProfile::Coding
        && agent_mode != crate::config::AgentMode::Plan
    {
        p.push_str(
            "# Delegation\n\
- No agent tools; don't search. `/delegate` unless config disables.\n\n",
        );
    }

    p.push_str("# Tool Format\n");
    match protocol {
        crate::config::ToolProtocol::Json => {
            p.push_str(
                "Active tool protocol: textual JSON fence. Call tools only as fenced `tool` blocks containing one JSON object; emit no prose before/after.\n\n\
                ```tool\n\
                {\"name\": \"tool_name\", \"arguments\": {...}}\n\
                ```\n\n\
                Rules: keys are \"name\" and \"arguments\"; argument values use their proper JSON types. Use only the ```tool fence (never ```tool_code, ```json, or another fence) and never duplicate a call. Batch independent reads as multiple fences; mutations run in order. Wait for results before the next calls.\n\n"
            );
        }
        crate::config::ToolProtocol::Native => {
            p.push_str(
                "Active tool protocol: textual native tags. Call tools only with native tags; emit no prose before/after.\n\n\
                [TOOL_CALLS]tool_name[ARGS]{\"arg_name\": \"value\"}\n\n\
                Rules: batch independent reads as multiple [TOOL_CALLS] markers; mutations run in order, control-plane calls first. Wait for results before the next calls. Arguments must be a valid JSON object matching the tool parameters.\n\n"
            );
        }
        crate::config::ToolProtocol::ApiNative => {
            p.push_str(
                "Active tool protocol: API-native. Tools use the API's native function-calling interface: invoke them directly; do NOT print tool calls as text or JSON. Batch independent reads together; mutations run in order, control-plane calls first. Wait for results before the next action. When complete, reply with a plain-text summary and no tool call.\n\n"
            );
        }
    }

    if policy.include_session_title_tool && agent_mode != crate::config::AgentMode::Plan {
        p.push_str(
            "First-turn session title: a concise title is already saved from the user's request. You may call `set_session_title` once to refine it before doing other work. Do not copy the full prompt, transcript, or secrets into the title.\n\n",
        );
    }

    if matches!(protocol, crate::config::ToolProtocol::ApiNative) {
        p.push_str(
            "# Tool Surface\n\
This request's tool list is filtered, not exhaustive. A listed tool is the only one carrying its argument schema here, and the list stays fixed for the whole turn. \
Call `list_mcp_tools` for the live MCP server and tool names instead of guessing; any registered tool also works when called by its exact name.\n\n",
        );
        return p;
    }

    p.push_str("For connected services (such as email), prefer their listed tools over guessed shell commands. Use `list_mcp_tools` to discover registered tools when needed.\n\n");
    p.push_str("Available tools:\n");
    for t in TOOLS {
        if !text_builtin_is_advertised(t, policy, agent_mode) {
            continue;
        }
        if policy.compact_text_prompt {
            p.push_str(&format!("- {} | Args: {}\n", t.name, t.arguments));
        } else {
            p.push_str(&format!(
                "- {} | Args: {} | {}\n",
                t.name, t.arguments, t.description
            ));
        }
    }
    if policy.include_mcp_tools {
        for (name, desc, schema) in collect_mcp_tools() {
            if agent_mode == crate::config::AgentMode::Plan {
                continue;
            }
            if policy.compact_text_prompt {
                p.push_str(&format!(
                    "- {} | Args: {}\n",
                    name,
                    serde_json::to_string(&schema).unwrap_or_default()
                ));
            } else {
                p.push_str(&format!(
                    "- {} | Args: {} | {}\n",
                    name,
                    serde_json::to_string(&schema).unwrap_or_default(),
                    desc
                ));
            }
        }
    }
    if policy.include_agent_tools && agent_mode != crate::config::AgentMode::Plan {
        p.push_str("- spawn_agent | Args: {\"task\":\"task description\",\"context_inheritance\":\"minimal|evidence|recent|fork\",\"evidence\":\"selected facts\"} | Start a fresh child; default minimal. Optional agent_type explorer|worker|default. Writes require explicit write_access or agent_type worker, plus allowed_paths and verification. Returns JSON with agent_id.\n");
        p.push_str("- send_agent | Args: {\"id\": subagent_id, \"message\": \"message\", \"interrupt\": false} | Follow up an idle subagent or steer an active child at its next safe boundary; interrupt stops its current turn and redirects it now.\n");
        if policy.profile == ToolSchemaProfile::Coding {
            p.push_str("- set_goal | Args: {\"goal\": \"goal description\"} | Set a new long-running task and switch the agent to continuous autoloop mode.\n");
            p.push_str("- todo_write | Args: {\"todos\": [{\"content\": \"step\", \"status\": \"pending|in_progress|completed\", \"priority\": \"high|medium|low\"}]} | Replace the persistent task plan. Use this at the start of multi-step work and update it as steps finish.\n");
        }
    }

    if policy.compact_text_prompt {
        p.push_str("\nUse the exact tool names and JSON argument shapes listed above.\n");
        return p;
    }

    match protocol {
        crate::config::ToolProtocol::Json => {
            p.push_str(
                "\nExample (task — needs a tool):\n\
User: Where is the agent loop implemented?\n\
Assistant:\n\
```tool\n\
{\"name\": \"grep\", \"arguments\": {\"pattern\": \"agent loop\", \"include\": \"*.rs\"}}\n\
```\n\n\
Example (conversation — no tool):\n\
User: hello, how are you?\n\
Assistant: Hi! Ready to help with your code. What are you working on?\n",
            );
        }
        crate::config::ToolProtocol::Native => {
            p.push_str(
                "\nExample (task — needs a tool):\n\
User: Where is the agent loop implemented?\n\
Assistant:\n\
[TOOL_CALLS]grep[ARGS]{\"pattern\": \"agent loop\", \"include\": \"*.rs\"}\n\n\
Example (conversation — no tool):\n\
User: hello, how are you?\n\
Assistant: Hi! Ready to help with your code. What are you working on?\n",
            );
        }
        crate::config::ToolProtocol::ApiNative => {}
    }

    p
}

pub fn tool_system_prompt(
    include_agent_tools: bool,
    protocol: crate::config::ToolProtocol,
    agent_mode: crate::config::AgentMode,
) -> String {
    tool_system_prompt_for_policy(
        ToolSchemaPolicy::root_for_mode(include_agent_tools, agent_mode),
        protocol,
        agent_mode,
    )
}
