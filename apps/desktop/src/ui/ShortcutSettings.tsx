// Settings › Keyboard: every shortcut the app answers, from the one table in
// lib/keys.ts. A command the user can change gets a row with its key in a Kbd:
// click it, press the new combination, and it is kept (Esc cancels). The
// recording rules and the conflict check come from the same module the app's
// key handler matches with, so this page and the handler cannot disagree.
//
// One row records at a time, and while it does the page takes the keyboard
// before anything else: no shortcut fires, and the settings search does not
// see the keys either. The composer's fixed editing keys stay on the "While
// typing" subpage.

import { useCallback, useEffect, useState } from "react";
import {
  APP_COMMANDS,
  type AppCommand,
  bindingFromEvent,
  bindingOf,
  bindingProblem,
  commandHint,
  formatBinding,
  type ShortcutGroup,
} from "../lib/keys";
import { resetShortcut, setShortcut } from "../state/shortcutSettings";
import { toast, useApp } from "../state/store";
import { Search, X } from "./icons";
import { cx, Kbd, noTextHelpers } from "./primitives";
import { SettingsSubpages } from "./SettingsSubpages";
import { fieldClass, Group, HintTip, Row } from "./settingsKit";
import { filterShortcuts } from "./shortcutFilter";

const REMAPPABLE_GROUPS: readonly ShortcutGroup[] = ["Threads", "App", "View", "Text", "Composer"];

export function ShortcutsPage() {
  const overrides = useApp((s) => s.shortcuts);
  /** The command whose key is being recorded, if one is. */
  const [recording, setRecording] = useState<string | null>(null);
  /** Why the last keys pressed were refused, under the row that is recording. */
  const [problem, setProblem] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  // Both the recorder and the row's reset end a recording; nothing else does.
  const stop = useCallback(() => {
    setRecording(null);
    setProblem(null);
  }, []);

  // Capture: the key that becomes a binding must not also open the palette,
  // close Settings, or land in the search field.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        stop();
        return;
      }
      const next = bindingFromEvent(e);
      // A modifier on its own, or a key the table does not name: keep waiting.
      if (!next) return;
      const why = bindingProblem(recording, next);
      if (why) {
        setProblem(why);
        return;
      }
      tellMoved(next, setShortcut(recording, next));
      stop();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, stop]);

  const landing = useApp((s) => s.settingsLanding);
  useEffect(() => {
    if (landing?.section === "keyboard") setFilter("");
  }, [landing]);
  const shown = filterShortcuts(
    APP_COMMANDS.map((command) =>
      command.remappable ? { ...command, binding: bindingOf(overrides, command.id) } : command,
    ),
    filter,
  );
  const fixed = shown.filter((command) => !command.remappable);

  return (
    <SettingsSubpages
      title="Keyboard"
      pages={
        fixed.length
          ? [
              {
                title: "While typing",
                preview: filter.trim()
                  ? undefined
                  : `${fixed.length} fixed shortcuts for messages and approvals`,
                content: (
                  <Group setting="While typing">
                    {fixed.map((command) => (
                      <Row key={command.id} title={command.label}>
                        <Kbd>{commandHint(command.binding, command)}</Kbd>
                      </Row>
                    ))}
                  </Group>
                ),
              },
            ]
          : []
      }
    >
      <div className="rc-shortcut-filter rc-header-glass sticky z-1 -mt-4 mb-2 flex items-center gap-2 bg-bg pt-6 pb-2">
        <label className={cx(fieldClass, "flex flex-1 items-center gap-2 focus-within:bg-fill-strong")}>
          <Search size={14} className="shrink-0 text-fg-faint" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter shortcuts"
            aria-label="Filter shortcuts"
            {...noTextHelpers}
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-fg-faint"
          />
          {filter && (
            <button
              type="button"
              aria-label="Clear shortcut filter"
              onClick={() => setFilter("")}
              className="flex size-4 shrink-0 items-center justify-center rounded-full text-fg-faint hover:text-fg"
            >
              <X size={12} strokeWidth={2.5} />
            </button>
          )}
        </label>
      </div>
      <p className="mb-6 flex max-w-[70ch] items-start gap-1 px-0 text-callout text-fg-muted">
        <span>
          Select a shortcut and press new keys. Esc cancels. Shortcuts under While typing are fixed.
        </span>
        <HintTip label="changing a key">
          A shortcut needs a modifier unless it is a function key or one of the thread list's marking keys. A
          key another command answers moves here, and that command is left with none.
        </HintTip>
      </p>
      {shown.length === 0 && (
        <Group>
          <Row title={`No shortcut matches “${filter.trim()}”`} subtitle="Search by name or by key." />
        </Group>
      )}
      {REMAPPABLE_GROUPS.map((group) => {
        const items = shown.filter((command) => command.remappable && command.group === group);
        if (!items.length) return null;
        return (
          <Group key={group} title={group}>
            {items.map((command) => (
              <ShortcutRow
                key={command.id}
                command={command}
                overrides={overrides}
                recording={recording === command.id}
                problem={recording === command.id ? problem : null}
                onToggle={() => {
                  if (recording === command.id) {
                    stop();
                    return;
                  }
                  setProblem(null);
                  setRecording(command.id);
                }}
                onReset={() => {
                  stop();
                  tellMoved(command.binding, resetShortcut(command.id));
                }}
              />
            ))}
          </Group>
        );
      })}
    </SettingsSubpages>
  );
}

/** Says where a key came from when giving it to a command took it from others. */
function tellMoved(binding: string, taken: AppCommand[]) {
  if (taken.length === 0) return;
  const from = taken.map((command) => command.label).join(", ");
  toast(`${formatBinding(binding)} moved from ${from}, which now has no shortcut`, "info");
}

/** One changeable command: its key, the recorder, and why a key was refused. */
function ShortcutRow({
  command,
  overrides,
  recording,
  problem,
  onToggle,
  onReset,
}: {
  command: AppCommand;
  overrides: Record<string, string>;
  recording: boolean;
  problem: string | null;
  onToggle: () => void;
  onReset: () => void;
}) {
  const binding = bindingOf(overrides, command.id);
  const hint = binding ? commandHint(binding, command) : "None";
  const changed = overrides[command.id] !== undefined;
  return (
    <Row
      title={command.label}
      status={problem ? <span className="text-warning">{problem}</span> : undefined}
      reset={changed ? onReset : undefined}
    >
      <button
        type="button"
        aria-pressed={recording}
        aria-label={
          recording
            ? `${command.label}: press the new keys, Esc to cancel`
            : `${command.label}: ${hint}. Change it`
        }
        onClick={onToggle}
        className={cx(
          "flex h-7 min-w-16 items-center justify-center gap-1.5 rounded-full px-3",
          recording ? "bg-accent/16 text-fg" : "bg-fill-subtle text-fg hover:bg-fill",
        )}
      >
        {recording ? (
          <span className="text-caption">Press keys…</span>
        ) : binding ? (
          <kbd className="font-mono font-semibold text-body tracking-widest text-fg">{hint}</kbd>
        ) : (
          <span className="text-caption text-fg-muted">{hint}</span>
        )}
      </button>
    </Row>
  );
}
