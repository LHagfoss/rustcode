/**
 * The `@` mentions of a sent message as links the transcript draws as chips. The composer spells a
 * model or machine mention out for the agent (`state/compose.ts` `mentionText`):
 * `@pi/deepseek (delegate: harness=pi, model=deepseek)` and `@Studio (machine: abc)`. Read back,
 * that is noise next to a thread mention's chip, so the message shows the same chip for each.
 */

export type MentionLink =
  | { kind: "agent"; token: string; harness: string; model?: string; effort?: string }
  | { kind: "machine"; name: string; id: string };

const AGENT = /@([^\s()[\]@]+) \(delegate: (harness=[^,)\s]+(?:, (?:model|effort)=[^,)\s]+)*)\)/g;
const MACHINE = /@([^@\n()[\]]{1,80}?) \(machine: ([^)\s]+)\)/g;

const DELEGATE_LINK = /^rustcode:\/\/delegate\?(.+)$/;
const MACHINE_LINK = /^rustcode:\/\/machine\/([^/?#\s]+)$/;

const label = (text: string) => text.replace(/[\\[\]]/g, (c) => `\\${c}`);

function agentLink(token: string, fields: string): string {
  const query = new URLSearchParams();
  for (const pair of fields.split(", ")) {
    const [key, value] = pair.split("=");
    if (key && value) query.set(key, value);
  }
  return `[@${label(token)}](rustcode://delegate?${query.toString()})`;
}

/** The message with its model and machine mentions written as links, the rest as it was. */
export function mentionLinks(text: string): string {
  if (!text.includes("(delegate: ") && !text.includes("(machine: ")) return text;
  return text
    .replace(AGENT, (_, token: string, fields: string) => agentLink(token, fields))
    .replace(
      MACHINE,
      (_, name: string, id: string) => `[@${label(name)}](rustcode://machine/${encodeURIComponent(id)})`,
    );
}

/** What a `rustcode://delegate` or `rustcode://machine` link points at, read from its label and URL. */
export function parseMentionLink(href: string, text: string): MentionLink | null {
  const name = text.replace(/^@/, "");
  const machine = MACHINE_LINK.exec(href);
  if (machine?.[1]) return { kind: "machine", name, id: decodeURIComponent(machine[1]) };
  const agent = DELEGATE_LINK.exec(href);
  if (!agent?.[1]) return null;
  const query = new URLSearchParams(agent[1]);
  const harness = query.get("harness");
  if (!harness) return null;
  return {
    kind: "agent",
    token: name,
    harness,
    ...(query.get("model") ? { model: query.get("model")! } : {}),
    ...(query.get("effort") ? { effort: query.get("effort")! } : {}),
  };
}

/** Whether a URL is one of the app's own mention links, which no page opens. */
export const isMentionLink = (href: string) => DELEGATE_LINK.test(href) || MACHINE_LINK.test(href);
