import { beforeEach, describe, expect, test } from "bun:test";
import { settingTarget } from "../ui/settingsIndex";
import { openSettingAt, openSettings, setSettingsSubpage, useApp } from "./store";

const state = () => useApp.getState();

beforeEach(() => {
  useApp.setState({ settings: null, settingsSubpage: null, settingsLanding: null });
});

describe("the open Settings subpage", () => {
  test("opens by name with its page, for the command palette", () => {
    openSettings("general", "Notifications");
    expect(state().settings).toBe("general");
    expect(state().settingsSubpage).toEqual({ section: "general", title: "Notifications" });
  });

  test("survives closing and reopening Settings", () => {
    openSettings("general", "Notifications");
    openSettings(null);
    expect(state().settings).toBeNull();
    openSettings("general");
    expect(state().settingsSubpage).toEqual({ section: "general", title: "Notifications" });
  });

  test("clicking a page in the open Settings shows its overview", () => {
    openSettings("general", "Notifications");
    openSettings("general");
    expect(state().settingsSubpage).toBeNull();
  });

  test("reopening on another page shows that page's overview", () => {
    openSettings("general", "Notifications");
    openSettings(null);
    openSettings("appearance");
    expect(state().settingsSubpage).toBeNull();
  });

  test("back leaves the subpage", () => {
    openSettings("general");
    setSettingsSubpage("Chat recaps");
    expect(state().settingsSubpage).toEqual({ section: "general", title: "Chat recaps" });
    setSettingsSubpage(null);
    expect(state().settingsSubpage).toBeNull();
  });

  test("a search result in a subpage opens it and lands on the row, or on the row that is always there", () => {
    openSettingAt("general", "Sound tone", settingTarget("general", "Sound tone"));
    expect(state().settingsSubpage).toEqual({ section: "general", title: "Notifications" });
    expect(state().settingsLanding).toEqual({
      section: "general",
      title: "Sound tone",
      fallback: "Notification sound",
    });
  });

  test("a search result on the page itself leaves the open subpage", () => {
    openSettings("general", "Notifications");
    openSettingAt("general", "Default project folder", settingTarget("general", "Default project folder"));
    expect(state().settingsSubpage).toBeNull();
    expect(state().settingsLanding).toEqual({ section: "general", title: "Default project folder" });
  });
});
