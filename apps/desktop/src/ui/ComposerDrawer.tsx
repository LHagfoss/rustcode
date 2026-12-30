// The drawer over the composer's box: the commands `/` is looking for, the threads `#` is, or the
// agents and files `@` is. Split out of ui/Composer.tsx, which owns what the drawer lists and what a
// picked row does.

import { useEffect, useLayoutEffect, useRef } from "react";
import type { SlashCommand } from "../acp/types";
import { observeSize } from "../lib/resize";
import type { MentionState } from "../state/compose";
import { SCOPES } from "../state/fileRefs";
import type { MentionSection } from "../state/mentionDrawer";
import { shortAge } from "../state/thread";
import type { DrawerEntry, DrawerRowItem } from "./composerMentions";
import { DRAWER_NAME, Marked } from "./drawerMarks";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronDown, ChevronUp, Command, FileText } from "./icons";
import { MachineMentionRow } from "./machineMentions";
import { cx, Kbd } from "./primitives";

/** What a thread's state says last in its row, in the sidebar's own words and tones. */
const MENTION_WORD: Record<MentionState, string> = {
  needs: "Needs you",
  working: "Working",
  open: "",
  settled: "Done",
};
const MENTION_TINT: Record<MentionState, string> = {
  needs: "text-warning",
  working: "text-accent",
  open: "",
  settled: "text-fg-muted",
};

// The drawer's row, shared by all four kinds: one line, the mark first, what it is last.
const DRAWER_ROW = "flex w-full items-center gap-2 rounded-menu-item px-3 py-1.5 text-left";

export default function ComposerDrawer({
  drawerRef,
  aboveRequests,
  drawerLabel,
  anyRows,
  emptyText,
  drawerRows,
  drawerQuery,
  selected,
  setSelected,
  expand,
  collapse,
  complete,
  reference,
  accept,
}: {
  aboveRequests: boolean;
  drawerRef: React.RefObject<HTMLDivElement | null>;
  drawerLabel: string;
  anyRows: boolean;
  emptyText: string;
  drawerRows: DrawerRowItem[];
  drawerQuery: string;
  selected: number;
  setSelected: (i: number) => void;
  expand: (section: MentionSection) => void;
  collapse: (section: MentionSection) => void;
  complete: (command: SlashCommand, run: boolean) => void;
  reference: (path: string) => void;
  accept: (entry: DrawerEntry, run: boolean) => void;
}) {
  // The drawer reaches up over the transcript, under the box's top edge. It tells the chat column how
  // far it does (`--rc-composer-float`, from the foot of the pane), so the jump-to-latest pill sits
  // above it instead of over it (ui/Transcript.tsx). Nothing floats above the pane otherwise.
  useLayoutEffect(() => {
    const el = drawerRef.current;
    if (!el) return;
    const main = el.closest<HTMLElement>('main[aria-label="Chat"]');
    if (!main) return;
    const parent = el.offsetParent;
    const root = document.documentElement;
    const publish = () => {
      if (aboveRequests && parent) {
        const room = parent.getBoundingClientRect().top - main.getBoundingClientRect().top - 56;
        el.style.setProperty("--rc-drawer-room", `${Math.max(40, Math.floor(room))}px`);
      }
      // `offsetTop`, not the drawer's own rect: the drawer rises in with `rc-in`, and a rect read
      // mid-animation leaves the pill a few px short of the drawer's settled top.
      const top = parent
        ? main.getBoundingClientRect().bottom - parent.getBoundingClientRect().top - el.offsetTop
        : 0;
      main.style.setProperty("--rc-composer-float", `${Math.max(0, Math.round(top))}px`);
      const drawerInset = top + window.innerHeight - main.getBoundingClientRect().bottom + 16;
      root.style.setProperty("--rc-chat-drawer-bottom", `${Math.ceil(drawerInset)}px`);
    };
    publish();
    const stop = observeSize(el, publish);
    const stopParent = parent ? observeSize(parent, publish) : undefined;
    window.addEventListener("resize", publish);
    return () => {
      stop();
      stopParent?.();
      window.removeEventListener("resize", publish);
      main.style.removeProperty("--rc-composer-float");
      root.style.removeProperty("--rc-chat-drawer-bottom");
    };
  }, [aboveRequests, drawerRef]);

  const commands = drawerRows[0]?.kind === "row" && drawerRows[0].entry.kind === "command";
  // The scroll follows the arrow keys: the list runs past the drawer's height, the row it is on
  // stays in view.
  const selectedRow = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row under the keys is the one that moves
  useEffect(() => {
    selectedRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // What every bound row is: one option of the list, lit while the arrows or the pointer are on it.
  const drawerRowProps = (i: number) => {
    const picked = i === selected;
    return {
      type: "button" as const,
      role: "option",
      "aria-selected": picked,
      ref: picked ? selectedRow : undefined,
      onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
      onPointerMove: () => {
        if (!picked) setSelected(i);
      },
      className: cx(DRAWER_ROW, commands && "h-8 shrink-0", picked && "bg-fill"),
    };
  };

  // The rest of a section, in place — or, with the section open, the way back to its few rows.
  const restRow = (section: MentionSection, hidden: number, i: number) => (
    <button key={`m:${section}`} {...drawerRowProps(i)} onClick={() => expand(section)}>
      <ChevronDown size={16} className="shrink-0 text-fg-muted" />
      <span className="min-w-0 flex-1 truncate text-fg-muted text-sub">
        {hidden > 0 ? `Show ${hidden} more` : "Show more"}
      </span>
    </button>
  );

  const fewerRow = (section: MentionSection, i: number) => (
    <button key={`l:${section}`} {...drawerRowProps(i)} onClick={() => collapse(section)}>
      <ChevronUp size={16} className="shrink-0 text-fg-muted" />
      <span className="min-w-0 flex-1 truncate text-fg-muted text-sub">Show fewer</span>
    </button>
  );

  const drawerRow = (entry: DrawerEntry, i: number) => {
    const row = drawerRowProps(i);
    switch (entry.kind) {
      case "emoji":
        return (
          <button key={`emoji:${entry.name}`} {...row} onClick={() => accept(entry, false)}>
            <span aria-hidden="true" className="w-4 shrink-0 text-center">
              {entry.glyph}
            </span>
            <span className={DRAWER_NAME}>
              <Marked text={`:${entry.name}:`} query={drawerQuery} />
            </span>
          </button>
        );
      case "command":
        return (
          <button key={`c:${entry.command.name}`} {...row} onClick={() => complete(entry.command, true)}>
            <Command size={16} className="shrink-0 text-fg-muted" />
            {/* A command that wants arguments says so before it is picked. */}
            <span className={DRAWER_NAME}>
              {entry.command.name}
              {entry.command.takesArguments && <span className="text-fg-faint"> …</span>}
            </span>
            <span className="min-w-0 flex-1 truncate text-fg-muted text-sub">
              {entry.command.description}
            </span>
            {/* What answers it: the app itself, not the harness. */}
            {(entry.command.action !== "execute" || entry.command.report) && (
              <span className="ml-auto shrink-0 rounded-xs bg-fill px-1.5 py-0.5 text-caption text-fg-muted">
                {entry.command.action === "skill" ? "Skill" : "App"}
              </span>
            )}
          </button>
        );
      case "file": {
        const cut = entry.path.lastIndexOf("/") + 1;
        const dir = entry.path.slice(0, cut);
        return (
          <button key={`f:${entry.path}`} {...row} onClick={() => reference(entry.path)}>
            <FileText
              size={16}
              className={cx("shrink-0", i === selected ? "text-accent" : "text-fg-muted")}
            />
            <span className={dir ? DRAWER_NAME : "min-w-0 flex-1 truncate font-medium text-fg text-sub"}>
              <Marked text={entry.path.slice(cut)} query={drawerQuery} />
            </span>
            {dir && (
              <span className="min-w-0 flex-1 truncate text-fg-muted text-sub">
                <Marked text={dir} query={drawerQuery} />
              </span>
            )}
            {i === selected && <Kbd>⏎</Kbd>}
          </button>
        );
      }
      case "keyword": {
        const keyword = SCOPES.find((candidate) => candidate.scope === entry.scope)!;
        return (
          <button key={`k:${keyword.word}`} {...row} onClick={() => accept(entry, false)}>
            <span
              aria-hidden="true"
              className="flex w-4 shrink-0 items-center justify-center font-mono font-semibold text-accent text-caption"
            >
              @
            </span>
            <span className={DRAWER_NAME}>
              <Marked text={keyword.label} query={drawerQuery} />
            </span>
            <span className="min-w-0 flex-1 truncate text-fg-muted text-sub">{keyword.hint}</span>
            {i === selected && (
              <span className="ml-auto shrink-0 rounded-xs bg-fill px-1.5 py-0.5 font-mono text-caption text-fg-muted">
                @{keyword.word}
              </span>
            )}
          </button>
        );
      }
      case "agent":
        return (
          <button key={`a:${entry.agent.token}`} {...row} onClick={() => accept(entry, false)}>
            <HarnessIcon
              id={entry.agent.harness}
              name={entry.agent.harnessName}
              size={16}
              className="shrink-0"
            />
            <span className={DRAWER_NAME}>
              <Marked text={entry.agent.name} query={drawerQuery} />
            </span>
            {/* One muted detail: the effort it would start on. The harness is the group's header, the
                login and plan are said there once. */}
            <span className="min-w-0 flex-1 truncate text-fg-muted text-sub">{entry.agent.effort}</span>
            {/* The token the row writes, on the row under the keys only, so what the message will
                say is no surprise without every row carrying it. */}
            {i === selected && (
              <span className="ml-auto max-w-[220px] shrink-0 truncate rounded-xs bg-fill px-1.5 py-0.5 font-mono text-caption text-fg-muted">
                @{entry.agent.token}
              </span>
            )}
          </button>
        );
      case "machine":
        return (
          <MachineMentionRow
            key={`mc:${entry.machine.id}`}
            machine={entry.machine}
            query={drawerQuery}
            row={row}
            onPick={() => accept(entry, false)}
          />
        );
      case "thread": {
        const thread = entry.thread;
        const hasProject = !!(thread.project && !thread.home);
        return (
          <button key={`t:${thread.id}`} {...row} onClick={() => accept(entry, false)}>
            <HarnessIcon
              id={thread.harness ?? "rustcode"}
              name={thread.harness}
              size={16}
              className="shrink-0"
            />
            <span
              className={hasProject ? DRAWER_NAME : "min-w-0 flex-1 truncate font-medium text-fg text-sub"}
            >
              <Marked text={thread.title} query={drawerQuery} />
            </span>
            {hasProject && (
              <span className="min-w-0 flex-1 truncate text-caption text-fg-muted">{thread.project}</span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {thread.delegate && (
                <span className="rounded-xs bg-fill px-1.5 py-0.5 text-caption text-fg-muted">Delegate</span>
              )}
              {MENTION_WORD[thread.state] && (
                <span className={cx("font-medium text-caption", MENTION_TINT[thread.state])}>
                  {MENTION_WORD[thread.state]}
                </span>
              )}
              {thread.updatedAt !== undefined && (
                <span className="text-caption text-fg-muted tabular">{shortAge(thread.updatedAt)}</span>
              )}
            </span>
          </button>
        );
      }
    }
  };

  return (
    <div
      ref={drawerRef}
      className={cx(
        "rc-composer-drawer rc-drawer-in absolute z-0 flex flex-col gap-0.5 overflow-y-auto px-2 pt-2 pb-5",
        commands ? "max-h-[16.5rem] scroll-pb-5" : "max-h-64",
        aboveRequests && "rc-drawer-above-requests",
        !commands && drawerRows.length > 6 && "fade-bottom [--rc-fade:20px]",
      )}
      role="listbox"
      aria-label={drawerLabel}
    >
      {/* Nothing at all to offer: the drawer says so where the field is about to be typed in. */}
      {!anyRows && <p className="px-3 pt-3 pb-7 text-fg-muted text-sub">{emptyText}</p>}
      {drawerRows.map((item) => {
        if (item.kind === "heading") {
          // A section's name: the rows under it are the drawer's options, never this line.
          return (
            <div
              key={`g:${item.label}`}
              role="presentation"
              className="px-3 pt-2 pb-1 font-medium text-caption text-fg-muted first:pt-1 not-first:mt-1 not-first:border-t not-first:border-border/50"
            >
              {item.label}
            </div>
          );
        }
        if (item.kind === "harness") {
          // Which harness the rows under it run on, marked as the app marks that harness.
          return (
            <div
              key={`h:${item.harness}`}
              role="presentation"
              className="flex items-center gap-2 px-3 pt-1.5 pb-1 text-caption text-fg-muted"
            >
              <span className="flex w-4 shrink-0 items-center justify-center">
                <HarnessIcon id={item.harness} name={item.name} size={12} />
              </span>
              <span className="truncate">{item.name}</span>
              {/* The login and what its plan has left, once for the group's rows. */}
              {(item.account || item.plan) && (
                <span className="ml-auto flex shrink-0 items-center gap-2 text-fg-muted">
                  {item.account && <span className="max-w-[140px] truncate">{item.account}</span>}
                  {item.plan && <span className="tabular">{item.plan}</span>}
                </span>
              )}
            </div>
          );
        }
        if (item.kind === "more") return restRow(item.section, item.hidden, item.index);
        if (item.kind === "less") return fewerRow(item.section, item.index);
        return drawerRow(item.entry, item.index);
      })}
    </div>
  );
}
