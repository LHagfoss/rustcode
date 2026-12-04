import { describe, expect, test } from "bun:test";
import { isOnline, subscribeOnline } from "./connectivity";

describe("subscribeOnline", () => {
  test("hears both events, and nothing once it unsubscribes", () => {
    const target = new EventTarget();
    let heard = 0;
    const stop = subscribeOnline(() => {
      heard += 1;
    }, target);
    target.dispatchEvent(new Event("offline"));
    target.dispatchEvent(new Event("online"));
    expect(heard).toBe(2);
    stop();
    target.dispatchEvent(new Event("online"));
    expect(heard).toBe(2);
  });
});

describe("isOnline", () => {
  test("answers a boolean even where the browser says nothing", () => {
    expect(typeof isOnline()).toBe("boolean");
  });
});
