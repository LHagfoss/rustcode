import { type Json, obj } from "../acp/jsonrpc";

/** The Discord account signed in to the desktop client, from its IPC handshake. */
export type DiscordUser = { username: string; displayName: string | null; avatarUrl: string | null };

/** The activity card Discord shows, or would show, for this app (`_rustcode/presence` › preview). */
export type PresencePreview = {
  name: string;
  details: string;
  state: string;
  imageText: string;
  buttons: { label: string; url: string }[];
  /** Unix seconds the elapsed timer counts from; only while Discord shows the activity. */
  startedAt: number | null;
  live: boolean;
  user: DiscordUser | null;
};

export type PresenceStatus = { enabled: boolean; discordDetected: boolean; preview: PresencePreview | null };

const text = (value: Json | undefined): string | null =>
  typeof value === "string" && value.trim() ? value : null;

const AVATAR_HOST = "https://cdn.discordapp.com/";

export function parsePresenceStatus(value: Json): PresenceStatus {
  const root = obj(value);
  return {
    enabled: root?.enabled === true,
    discordDetected: root?.discordDetected === true,
    preview: parsePreview(root?.preview),
  };
}

function parsePreview(value: Json | undefined): PresencePreview | null {
  const root = obj(value ?? null);
  if (!root) return null;
  const rawButtons = Array.isArray(root.buttons) ? root.buttons : [root.button ?? null];
  const buttons = rawButtons.flatMap((value) => {
    const button = obj(value);
    const label = text(button?.label);
    const url = text(button?.url);
    return label && url ? [{ label, url }] : [];
  });
  const user = obj(root.user ?? null);
  const username = text(user?.username);
  const avatarUrl = text(user?.avatarUrl);
  return {
    name: text(root.name) ?? "RustCode",
    details: text(root.details) ?? "",
    state: text(root.state) ?? "",
    imageText: text(root.imageText) ?? "",
    buttons,
    startedAt: typeof root.startedAt === "number" && root.startedAt > 0 ? root.startedAt : null,
    live: root.live === true,
    user: username
      ? {
          username,
          displayName: text(user?.displayName),
          avatarUrl: avatarUrl?.startsWith(AVATAR_HOST) ? avatarUrl : null,
        }
      : null,
  };
}

/** Discord's "12:04 elapsed" / "1:02:09 elapsed". */
export function elapsedLabel(startedAt: number, nowMs: number): string {
  const total = Math.max(0, Math.floor(nowMs / 1000) - startedAt);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${h > 0 ? `${h}:${pad(m)}` : pad(m)}:${pad(s)} elapsed`;
}
