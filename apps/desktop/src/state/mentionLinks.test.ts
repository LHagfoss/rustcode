import { describe, expect, test } from "bun:test";
import { mentionText } from "./compose";
import { mentionLinks, parseMentionLink } from "./mentionLinks";

describe("mention links in a sent message", () => {
  test("a model mention reads as a link back to what it delegates to", () => {
    const sent = `ask ${mentionText({ kind: "agent", harness: "pi", model: "deepseek/flash", effort: "high", token: "pi/deepseek/flash" })} to check`;
    const out = mentionLinks(sent);
    expect(out).toBe(
      "ask [@pi/deepseek/flash](rustcode://delegate?harness=pi&model=deepseek%2Fflash&effort=high) to check",
    );
    const [, label, href] = /\[(.+?)\]\((.+?)\)/.exec(out) ?? [];
    expect(parseMentionLink(href ?? "", label ?? "")).toEqual({
      kind: "agent",
      token: "pi/deepseek/flash",
      harness: "pi",
      model: "deepseek/flash",
      effort: "high",
    });
  });

  test("a machine whose name has spaces keeps its whole name, and an earlier @ is left alone", () => {
    const sent = `ping @bob, then run on ${mentionText({ kind: "machine", id: "local", name: "Lucas MacBook" })}`;
    expect(mentionLinks(sent)).toBe("ping @bob, then run on [@Lucas MacBook](rustcode://machine/local)");
    expect(parseMentionLink("rustcode://machine/local", "@Lucas MacBook")).toEqual({
      kind: "machine",
      name: "Lucas MacBook",
      id: "local",
    });
  });

  test("a message without mentions is unchanged, and an ordinary link is not one", () => {
    expect(mentionLinks("hello @codex there")).toBe("hello @codex there");
    expect(parseMentionLink("https://example.com", "x")).toBeNull();
  });
});
