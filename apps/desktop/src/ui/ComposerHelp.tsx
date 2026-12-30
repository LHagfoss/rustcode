import { Dialog } from "radix-ui";
import { create } from "zustand";
import { X } from "./icons";

const useComposerHelp = create(() => false);
export function openComposerHelp() {
  useComposerHelp.setState(true);
}

const shortcuts = [
  ["@", "Files, agents and machines", "Search project files, choose an agent or find a paired computer."],
  ["#", "Threads", "Type part of a thread title to reference it, including a running delegate."],
  ["/", "Commands", "Start with / to run a command. Use /help to reopen this guide."],
];

export function ComposerHelp() {
  const open = useComposerHelp();
  return (
    <Dialog.Root open={open} onOpenChange={(value) => useComposerHelp.setState(value)}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content className="elevated fixed top-1/2 left-1/2 z-50 w-[min(420px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 p-5 outline-none">
          <div className="flex items-center justify-between">
            <Dialog.Title className="font-semibold text-body">Composer shortcuts</Dialog.Title>
            <Dialog.Close
              aria-label="Close"
              className="flex size-7 rc-icon-button text-fg-muted hover:bg-fill hover:text-fg"
            >
              <X size={16} />
            </Dialog.Close>
          </div>
          {shortcuts.map(([key, title, detail]) => (
            <div key={key} className="mt-4 flex items-start gap-3">
              <kbd className="flex size-7 shrink-0 items-center justify-center rounded-md bg-fill font-medium text-body">
                {key}
              </kbd>
              <div>
                <div className="font-medium text-callout">{title}</div>
                <p className="text-sub text-fg-muted">{detail}</p>
              </div>
            </div>
          ))}
          <Dialog.Description className="mt-4 border-t border-border pt-3 text-sub text-fg-muted">
            Use ↑ and ↓ to browse, Enter to select and Esc to dismiss.
          </Dialog.Description>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
