import { describe, expect, test } from "bun:test";
import { type InstallFacts, installOffer } from "./installApp";

const facts = (over: Partial<InstallFacts> = {}): InstallFacts => ({
  standalone: false,
  ios: false,
  promptReady: false,
  ...over,
});

describe("installOffer", () => {
  test("an installed app has nothing left to offer", () => {
    expect(installOffer(facts({ standalone: true }))).toBe("installed");
    expect(installOffer(facts({ standalone: true, promptReady: true }))).toBe("installed");
  });

  test("a browser that can install says so with a button", () => {
    expect(installOffer(facts({ promptReady: true }))).toBe("prompt");
  });

  test("iOS never offers the prompt, so it gets the Share menu hint", () => {
    expect(installOffer(facts({ ios: true }))).toBe("ios-hint");
  });

  test("a desktop browser with no offer shows nothing", () => {
    expect(installOffer(facts())).toBe("none");
  });
});
