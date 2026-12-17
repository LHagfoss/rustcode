import { useEffect, useState } from "react";
import { elapsedLabel, type PresencePreview } from "../state/discordPresence";
import { cx } from "./primitives";

/**
 * A small picture of the activity on the user's Discord profile: who is signed in to
 * Discord's desktop app, and the RustCode card with its details, state, timer and button.
 */
export function DiscordPresenceCard({ preview, enabled }: { preview: PresencePreview; enabled: boolean }) {
  const user = preview.user;
  const name = user?.displayName ?? user?.username ?? "Your Discord profile";
  return (
    <figure
      aria-label="Discord profile preview"
      className={cx(
        "flex w-full max-w-80 flex-col gap-3 rounded-xl bg-surface-2 px-4 py-3 transition-opacity duration-150",
        !enabled && "opacity-55",
      )}
    >
      <div className="flex items-center gap-3">
        <ProfileAvatar url={user?.avatarUrl ?? null} name={name} />
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-callout font-medium text-fg">{name}</span>
          <span className="truncate text-caption text-fg-muted">
            {user ? `@${user.username}` : "Shown once Discord is open"}
          </span>
        </div>
        <LiveMark live={enabled && preview.live} />
      </div>
      <div className="flex flex-col gap-2 border-t border-separator pt-3">
        <span className="text-caption font-medium tracking-wide text-fg-muted uppercase">Playing</span>
        <div className="flex items-start gap-3">
          <img
            src="/icon-192.png"
            alt=""
            title={preview.imageText || undefined}
            className="size-14 shrink-0 rounded-md"
            draggable={false}
          />
          <div className="flex min-w-0 flex-col text-caption leading-snug">
            <span className="truncate text-callout font-medium text-fg">{preview.name}</span>
            {preview.details && <span className="truncate text-fg-muted">{preview.details}</span>}
            {preview.state && <span className="truncate text-fg-muted">{preview.state}</span>}
            {enabled && preview.startedAt !== null && <Elapsed startedAt={preview.startedAt} />}
          </div>
        </div>
        {preview.buttons.map((button) => (
          <span
            key={button.url}
            aria-hidden
            className="flex h-7 items-center justify-center rounded-md bg-fill text-caption font-medium text-fg"
          >
            {button.label}
          </span>
        ))}
      </div>
    </figure>
  );
}

function ProfileAvatar({ url, name }: { url: string | null; name: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (url && failedUrl !== url) {
    return (
      <img
        src={url}
        alt=""
        className="size-9 shrink-0 rounded-full bg-fill"
        referrerPolicy="no-referrer"
        draggable={false}
        onError={() => setFailedUrl(url)}
      />
    );
  }
  return (
    <span
      aria-hidden
      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill text-callout font-medium text-fg-muted"
    >
      {name.trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}

function LiveMark({ live }: { live: boolean }) {
  return (
    <span className="ms-auto flex shrink-0 items-center gap-2 text-caption text-fg-faint">
      <span className={cx("size-1.5 rounded-full", live ? "bg-success" : "bg-fg-faint")} />
      {live ? "Live" : "Preview"}
    </span>
  );
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return <span className="text-fg-muted tabular-nums">{elapsedLabel(startedAt, now)}</span>;
}
