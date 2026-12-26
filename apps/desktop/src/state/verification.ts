import { displayCommand } from "../lib/command";
import { commandOf } from "../lib/toolBody";
import { inferToolKind } from "./fold";
import type { TranscriptItem } from "./thread";

const testRunner =
  /^(?:(?:bun|npm|pnpm|yarn) (?:run )?(?:test|check)|cargo (?:test|nextest run)|go test|(?:python3? -m )?(?:pytest|unittest)|(?:npx |bunx )?(?:vitest|jest|playwright test)|dotnet test|make test)(?:\s|$)/;
const writes =
  /^(?:sed -i|perl -i|touch|rm|mv|cp|tee|apply_patch|git (?:restore|checkout|switch|pull|merge|reset)|cargo fmt|(?:bun|npm|pnpm|yarn) run format)\b|(?:^|\s)>{1,2}\s*[^&]/;

export function verification(items: readonly TranscriptItem[] = []) {
  let edited = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.kind !== "tool" || item.parent || item.denial) continue;
    const kind = inferToolKind(item);
    if (item.diffs.length || (["edit", "delete", "move"].includes(kind) && item.status === "completed"))
      edited = true;
    if (kind !== "execute") continue;
    const command = displayCommand(commandOf(item.input) ?? item.detail ?? item.title);
    const run = command.replace(/^cd [^;&|\n]+ && /, "");
    if (!testRunner.test(run) || /[;&|\n\x60]|[$][(]|--no-run|--collect-only|--dry-run/.test(run)) {
      if (writes.test(run) || /\b(?:write_text|write_bytes|writeFileSync)\(/.test(run)) edited = true;
      continue;
    }
    const label =
      item.status === "failed" || (item.exitCode !== undefined && item.exitCode !== 0)
        ? "Test command failed"
        : item.status === "interrupted"
          ? "Test interrupted"
          : item.background || item.status === "pending"
            ? "Result pending"
            : item.status === "in_progress"
              ? "Testing…"
              : "Test command passed";
    return {
      label: edited ? "Edited since test" : label,
      warning: edited || label === "Test command failed",
      tip: [command, label, "Based on tools in this thread. External edits may be missing."].join("\n"),
    };
  }
  return {
    label: "No test observed",
    warning: false,
    tip: "No recognized test command in the loaded thread history.",
  };
}
