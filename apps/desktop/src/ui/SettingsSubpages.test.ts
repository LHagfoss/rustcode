import { expect, test } from "bun:test";
import { handleSettingsBack, isSettingsBackKey, jumpFade } from "./SettingsSubpages";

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

test("Machines handles Back before it bubbles to window thread navigation", () => {
  let backs = 0;
  const press = (editing: boolean) => {
    const event = Object.assign(
      new Event("keydown", { bubbles: true, cancelable: true }),
      key("[", { metaKey: true }),
    );
    Object.defineProperty(event, "target", { value: { closest: () => editing } });
    handleSettingsBack(event as unknown as KeyboardEvent, () => backs++);
    return [event.defaultPrevented, event.cancelBubble];
  };
  expect(press(true)).toEqual([false, false]);
  expect(press(false)).toEqual([true, true]);
  expect(backs).toBe(1);
});

test("section chips hint only at the edges with more sections to reveal", () => {
  const fade = (scrollLeft: number, clientWidth = 400) =>
    jumpFade({ scrollLeft, clientWidth, scrollWidth: 800 });
  expect(fade(0, 800)).toBe("");
  expect(fade(0)).toBe("fade-right");
  expect(fade(200)).toBe("fade-x");
  expect(fade(399.5)).toBe("fade-left");
});
