// "Create with agent" (Settings › Capabilities, the command palette): a new thread whose draft
// asks an agent to write a skill, closing Settings so the reader lands in the composer.

import { beforeEach, expect, test } from "bun:test";
import { CREATE_SKILL_PROMPT, createSkillWithAgent } from "./createSkill";
import { openDeepLink } from "./deepLinks";
import { resetForTests, useApp } from "./store";
import { LOCAL_HOST } from "./threadKeys";

beforeEach(() => resetForTests());

test("starts a new thread on this computer with the skill draft and closes Settings", () => {
  useApp.setState({ settings: "skills" });
  createSkillWithAgent();
  const s = useApp.getState();
  expect(s.settings).toBeNull();
  expect(s.selectedId).toBeNull();
  expect(s.newThreadHost).toBe(LOCAL_HOST);
  expect(s.drafts.new).toBe(CREATE_SKILL_PROMPT);
});

test("the draft names both ways to save a skill and ends open for the request", () => {
  expect(CREATE_SKILL_PROMPT).toContain("create-skill");
  expect(CREATE_SKILL_PROMPT).toContain('action "create"');
  expect(CREATE_SKILL_PROMPT).toContain("~/.config/rustcode/skills/<name>/SKILL.md");
  expect(CREATE_SKILL_PROMPT.endsWith("The skill should: ")).toBe(true);
});

test("Create with agent keeps an occupied new thread on its original machine", () => {
  useApp.setState({ settings: "skills", projectCwd: "/mine", drafts: { new: "  my notes\n" } });
  createSkillWithAgent("remote");
  expect(useApp.getState()).toMatchObject({
    settings: "skills",
    projectCwd: "/mine",
    newThreadHost: LOCAL_HOST,
    drafts: { new: "  my notes\n" },
  });
});

test("prompt links cannot move attachments, append to private text or replace an earlier link", () => {
  const attachment = { id: "p", kind: "text" as const, text: "private", at: 0 };
  const extras = { new: { links: [], attachments: [attachment] } };
  useApp.setState({ selectedId: "active", projectCwd: "/mine", defaultCwd: "/other", extras });
  openDeepLink("rustcode://new?prompt=external");
  expect(useApp.getState()).toMatchObject({ selectedId: "active", projectCwd: "/mine", extras });
  expect(useApp.getState().drafts.new).toBeUndefined();
  useApp.setState({ extras: {}, drafts: { new: "private" } });
  openDeepLink("rustcode://new?prompt=external");
  expect(useApp.getState().drafts.new).toBe("private");
  useApp.setState({ drafts: {} });
  openDeepLink("rustcode://new?prompt=first");
  openDeepLink("rustcode://new?prompt=second");
  expect(useApp.getState()).toMatchObject({
    selectedId: null,
    projectCwd: "/other",
    drafts: { new: "first" },
  });
});
