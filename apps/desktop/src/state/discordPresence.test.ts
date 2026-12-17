import { describe, expect, test } from "bun:test";
import { elapsedLabel, parsePresenceStatus } from "./discordPresence";

describe("Discord presence preview", () => {
  test("reads the engine's preview and the signed-in user", () => {
    const status = parsePresenceStatus({
      enabled: true,
      discordDetected: true,
      preview: {
        name: "RustCode",
        details: "rustcode",
        state: "v1.2.0 · 4.1m tokens recorded",
        imageText: "RustCode — GitHub repository",
        button: { label: "Visit repo", url: "https://github.com/LHagfoss/rustcode" },
        buttons: [
          { label: "Visit repo", url: "https://github.com/LHagfoss/rustcode" },
          { label: "Install", url: "https://github.com/LHagfoss/rustcode#install" },
        ],
        startedAt: 1_700_000_000,
        live: true,
        user: {
          id: "1",
          username: "nelly",
          displayName: "Nelly",
          avatarUrl: "https://cdn.discordapp.com/avatars/1/abc.png?size=128",
        },
      },
    });
    expect(status.preview?.live).toBe(true);
    expect(status.preview?.buttons.map((button) => button.label)).toEqual(["Visit repo", "Install"]);
    expect(status.preview?.user).toEqual({
      username: "nelly",
      displayName: "Nelly",
      avatarUrl: "https://cdn.discordapp.com/avatars/1/abc.png?size=128",
    });
  });

  test("an older engine without a preview, or one with no user yet, still parses", () => {
    expect(parsePresenceStatus({ enabled: false, discordDetected: false })).toEqual({
      enabled: false,
      discordDetected: false,
      preview: null,
    });
    const status = parsePresenceStatus({
      enabled: true,
      preview: { details: "app", startedAt: null, user: null },
    });
    expect(status.preview).toMatchObject({
      name: "RustCode",
      details: "app",
      startedAt: null,
      live: false,
      user: null,
    });
  });

  test("an avatar from anywhere but Discord's CDN is dropped", () => {
    const status = parsePresenceStatus({
      preview: { user: { username: "a", avatarUrl: "https://example.com/a.png" } },
    });
    expect(status.preview?.user?.avatarUrl).toBeNull();
  });

  test("elapsed reads like Discord's timer", () => {
    expect(elapsedLabel(100, 100_000 + 65_000)).toBe("01:05 elapsed");
    expect(elapsedLabel(100, 100_000 + 3_725_000)).toBe("1:02:05 elapsed");
    expect(elapsedLabel(100, 0)).toBe("00:00 elapsed");
  });
});
