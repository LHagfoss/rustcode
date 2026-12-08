import { expect, test } from "bun:test";
import { isSettingsBackKey } from "./SettingsSubpages";

const key = (key: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey", boolean>> = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...mods,
});

test("Esc on a Settings subpage is left to close Settings, not to step back", () => {
  expect(isSettingsBackKey(key("Escape"))).toBe(false);
});

test("⌘[ and Alt+← step back out of a Settings subpage", () => {
  expect(isSettingsBackKey(key("[", { metaKey: true }))).toBe(true);
  expect(isSettingsBackKey(key("ArrowLeft", { altKey: true }))).toBe(true);
  expect(isSettingsBackKey(key("ArrowLeft"))).toBe(false);
  expect(isSettingsBackKey(key("[", { metaKey: true, ctrlKey: true }))).toBe(false);
});
