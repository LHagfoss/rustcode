import { Dialog } from "radix-ui";
import { useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { APP_COMMANDS, bindingOf, commandHint } from "../lib/keys";
import { withComposerAppCommands } from "../state/commands";
import { commandsFor, useApp } from "../state/store";
import { Bot, FileText, MessageSquare, Monitor, Search, SquareTerminal, X } from "./icons";

const useComposerHelp = create(() => false);
export function openComposerHelp() {
  useComposerHelp.setState(true);
}

type HelpRow = { title: string; key: string; detail?: string; icon?: typeof FileText };

const examples: HelpRow[] = [
  {
    icon: FileText,
    title: "Reference a file",
    detail: "Search by name or path in your project.",
    key: "@README",
  },
  {
    icon: MessageSquare,
    title: "Link a thread",
    detail: "Find a conversation or running delegate by title.",
    key: "#login",
  },
  { icon: Bot, title: "Choose an agent", detail: "Type part of an agent’s name to find it.", key: "@review" },
  { icon: Monitor, title: "Find a machine", detail: "Look up a paired computer by name.", key: "@laptop" },
  {
    icon: SquareTerminal,
    title: "Run a command",
    detail: "Start with / to browse available commands.",
    key: "/help",
  },
];

function HelpContent() {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const commands = useApp(useShallow((s) => commandsFor(s, s.selectedId)));
  const shortcuts = useApp((s) => s.shortcuts);
  const [query, setQuery] = useState("");
  const [section, setSection] = useState("Examples");
  const search = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const sections: { name: string; rows: HelpRow[] }[] = [
      { name: "Examples", rows: examples },
      {
        name: "Commands",
        rows: withComposerAppCommands(commands).map((c) => ({
          title: c.description || c.name,
          key: c.name,
        })),
      },
      {
        name: "Shortcuts",
        rows: APP_COMMANDS.filter((c) => c.group === "Composer" || c.id === "command-palette").map((c) => ({
          title: c.label,
          key: commandHint(bindingOf(shortcuts, c.id), c) || "Unassigned",
        })),
      },
    ];
    return sections.map(({ name, rows }) => ({
      name,
      rows: rows.map((row) => ({
        ...row,
        text: [row.title, row.key, row.detail].join(" ").toLowerCase(),
      })),
    }));
  }, [commands, shortcuts]);
  const results = groups.flatMap(({ name, rows }) => {
    if (!search) return section === name ? [{ name, matches: rows }] : [];
    const matches = rows.filter((row) => row.text.includes(search));
    return matches.length ? [{ name, matches }] : [];
  });

  return (
    <Dialog.Content
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        input.current?.focus();
      }}
      style={{ height: "min(500px, calc(100dvh - 32px))", width: "min(540px, calc(100vw - 32px))" }}
      className="elevated fixed top-1/2 left-1/2 z-50 flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden outline-none"
    >
      <div className="flex items-center justify-between px-5 pt-4 pb-3">
        <Dialog.Title className="font-semibold text-body">Composer help</Dialog.Title>
        <Dialog.Close
          aria-label="Close"
          className="flex size-7 rc-icon-button text-fg-muted hover:bg-fill hover:text-fg"
        >
          <X size={16} />
        </Dialog.Close>
      </div>
      <label className="mx-5 flex items-center gap-2 rounded-lg border border-border bg-fill px-3 py-2 text-fg-muted focus-within:border-accent">
        <Search size={16} />
        <input
          ref={input}
          aria-label="Search help"
          placeholder="Search examples, commands and shortcuts…"
          value={query}
          onChange={(e) => {
            list.current?.scrollTo(0, 0);
            setQuery(e.target.value);
          }}
          className="min-w-0 flex-1 bg-transparent text-callout text-fg outline-none"
        />
      </label>
      <div className="flex gap-1 border-b border-border px-4 py-2">
        {groups.map(({ name }) => (
          <button
            key={name}
            type="button"
            aria-pressed={!search && section === name}
            onClick={() => {
              list.current?.scrollTo(0, 0);
              setSection(name);
              setQuery("");
            }}
            className={`rounded-full px-2 py-1 text-sub font-medium ${!search && section === name ? "bg-accent/12 text-accent" : "text-fg-muted hover:bg-fill"}`}
          >
            {name}
          </button>
        ))}
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-5 py-1">
        {!results.length && (
          <p role="status" className="py-10 text-center text-callout text-fg-muted">
            No matches. Try “file”, “send” or “/”.
          </p>
        )}
        {results.map(({ name, matches }) => (
          <section key={name}>
            {search && <h3 className="pt-3 text-sub font-medium text-accent">{name}</h3>}
            {matches.map((row) => (
              <div
                key={row.key + row.title}
                className="flex items-center gap-3 border-b border-border py-3 last:border-0"
              >
                {row.icon && <row.icon size={18} className="shrink-0 text-fg-muted" />}
                <div className="min-w-0 flex-1 text-callout wrap-anywhere">
                  {row.title}
                  {row.detail && <p className="text-sub text-fg-muted">{row.detail}</p>}
                </div>
                <kbd className="max-w-[45%] rounded-md border border-border bg-fill px-2 py-1 font-mono text-sub wrap-anywhere">
                  {row.key}
                </kbd>
              </div>
            ))}
          </section>
        ))}
      </div>
      <Dialog.Description className="border-t border-border px-5 py-3 text-sub text-fg-muted">
        In the composer, use ↑ ↓ to browse and Enter to select. Esc closes help.
      </Dialog.Description>
    </Dialog.Content>
  );
}

export function ComposerHelp() {
  const open = useComposerHelp();
  return (
    <Dialog.Root open={open} onOpenChange={(value) => useComposerHelp.setState(value)}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <HelpContent />
      </Dialog.Portal>
    </Dialog.Root>
  );
}
