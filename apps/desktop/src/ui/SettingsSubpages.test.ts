import { expect, test } from "bun:test";
import { handleJumpWheel, handleSettingsBack, isSettingsBackKey, jumpFade } from "./SettingsSubpages";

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

test("the wheel scrolls section chips only while more chips can be revealed in that direction", () => {
  const nav = { scrollLeft: 0, clientWidth: 400, scrollWidth: 800 };
  const wheel = (deltaY: number, options: Partial<WheelEvent> = {}) => {
    const event = Object.assign(new Event("wheel", { cancelable: true }), {
      ctrlKey: false,
      deltaMode: 0,
      deltaX: 0,
      deltaY,
      ...options,
    });
    handleJumpWheel(nav, event);
    return [nav.scrollLeft, event.defaultPrevented];
  };
  expect(wheel(-80)).toEqual([0, false]);
  expect(wheel(80)).toEqual([80, true]);
  expect(wheel(80, { ctrlKey: true })).toEqual([80, false]);
  expect(wheel(2, { deltaX: 60 })).toEqual([80, false]);
  expect(wheel(0, { shiftKey: true, deltaX: 60 })).toEqual([80, false]);
  expect(wheel(320, { shiftKey: true })).toEqual([400, true]);
  expect(wheel(80)).toEqual([400, false]);
  expect(wheel(-3, { deltaMode: 1 })).toEqual([352, true]);
  nav.scrollLeft = 0;
  nav.scrollWidth = nav.clientWidth;
  expect(wheel(80)).toEqual([0, false]);
});
