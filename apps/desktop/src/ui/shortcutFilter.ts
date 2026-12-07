import type { AppCommand } from "../lib/keys";
import { commandHint, formatBinding, parseBinding } from "../lib/keys";
import { currentPlatform, type Platform } from "../lib/platform";

const MOD_WORDS = ["mod", "cmd", "command", "ctrl"];
const ALT_WORDS = ["alt", "option", "opt"];
const SYMBOLS: Record<string, string> = {
  "⌘": " cmd ",
  "⌥": " alt ",
  "⇧": " shift ",
  "⌃": " ctrl ",
  "⏎": " enter ",
  "↵": " enter ",
  "⇥": " tab ",
  "⎋": " escape ",
  "⌫": " backspace ",
  "␣": " space ",
};

export function normalizeQuery(text: string): string {
  const spelled = [...text].map((char) => SYMBOLS[char] ?? char).join("");
  return spelled.toLowerCase().replaceAll("+", " ").replace(/\s+/g, " ").trim();
}

function bindingSpellings(binding: string, platform: Platform): string[] {
  if (!binding) return [];
  const parsed = parseBinding(binding);
  if (!parsed) return [normalizeQuery(binding)];
  const choices: string[][] = [];
  if (parsed.mod) choices.push(MOD_WORDS);
  if (parsed.alt) choices.push(ALT_WORDS);
  if (parsed.shift) choices.push(["shift"]);
  let combinations = [""];
  for (const words of choices) {
    combinations = combinations.flatMap((prefix) =>
      words.map((word) => (prefix ? `${prefix} ${word}` : word)),
    );
  }
  return [
    normalizeQuery(binding),
    ...combinations.map((prefix) => normalizeQuery(`${prefix} ${parsed.key}`)),
    normalizeQuery(formatBinding(binding, platform)),
  ];
}

function searchableText(command: AppCommand, platform: Platform): string {
  const parts = [command.label, command.display ?? "", commandHint(command.binding, command)];
  parts.push(...bindingSpellings(command.binding, platform));
  return normalizeQuery(parts.filter(Boolean).join(" "));
}

export function matchesShortcutQuery(
  command: AppCommand,
  query: string,
  platform: Platform = currentPlatform(),
): boolean {
  const wanted = normalizeQuery(query);
  if (!wanted) return true;
  return searchableText(command, platform).includes(wanted);
}

export function filterShortcuts(
  commands: readonly AppCommand[],
  query: string,
  platform: Platform = currentPlatform(),
): AppCommand[] {
  return commands.filter((command) => matchesShortcutQuery(command, query, platform));
}
