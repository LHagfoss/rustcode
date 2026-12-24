import { prefillNewThread } from "./threadOpen";

/**
 * The draft "Create with agent" starts a thread with (Settings › Capabilities, the command
 * palette). It names the built-in `create-skill` skill and both ways to save one, so a harness
 * that does not load RustCode's built-in skills still knows where a skill goes; it ends open for
 * the reader to say what the skill is for.
 */
export const CREATE_SKILL_PROMPT =
  'Create a new RustCode skill. Follow the create-skill skill if you have it. Save it with the RustCode MCP tool manage_capabilities (kind "skill", action "create"), or write ~/.config/rustcode/skills/<name>/SKILL.md. Ask me anything you need first.\n\nThe skill should: ';

/** A new thread (on `host`'s machine when named) whose draft asks an agent to write a skill. */
export function createSkillWithAgent(host?: string) {
  prefillNewThread(CREATE_SKILL_PROMPT, { host });
}
