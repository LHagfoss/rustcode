import { ShieldAlert } from "./icons";

/** What ⏎ does to the approval that waits: the message declines it and says what to do instead. */
export function DeclineNotice({ waiting }: { waiting: number }) {
  return (
    <div
      role="status"
      className="flex h-7 min-w-0 items-center gap-1.5 px-4 pt-1 text-caption text-warning rc-in"
    >
      <ShieldAlert size={12} className="shrink-0" />
      <span className="min-w-0 truncate font-medium">
        Sending denies request{waiting > 1 ? ` · +${waiting - 1}` : ""}
      </span>
    </div>
  );
}

/** The Send button's tip: it names the decline while an approval waits on a written message. */
export const sendTip = (declines: boolean) => (declines ? "Deny and send (⏎)" : "Send (⏎)");
