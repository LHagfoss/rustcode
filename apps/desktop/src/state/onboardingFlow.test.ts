import { describe, expect, test } from "bun:test";
import { BUILTIN_CAPABILITIES, type Harness, type HarnessSnapshot } from "../acp/types";
import {
  continueBlocker,
  defaultChoices,
  groupForOnboarding,
  harnessesToTurnOn,
  harnessStage,
  installWords,
  setupDefault,
  stageLabel,
  verifiedReady,
} from "./onboardingFlow";

const base: Harness = {
  id: "codex",
  name: "Codex",
  kind: "codex",
  builtin: false,
  known: true,
  enabled: false,
  command: ["codex", "app-server"],
  installed: true,
  auth: "ok",
  capabilities: { ...BUILTIN_CAPABILITIES, steer: "next_turn", effort: true },
  models: [],
};
const claude: Harness = { ...base, id: "claude-code", name: "Claude Code", auth: "needs_login" };
const gemini: Harness = { ...base, id: "gemini", name: "Gemini CLI", installed: false, auth: "unknown" };
const opencode: Harness = { ...base, id: "opencode", name: "OpenCode", auth: "unknown" };
const rustcode: Harness = { ...base, id: "rustcode", name: "RustCode", builtin: true, enabled: false };

const snap = (harnesses: Harness[]): HarnessSnapshot => ({
  harnesses,
  default: { harness: "rustcode", model: null, effort: null },
  onboarded: false,
});
const none = () => null;

describe("onboarding stages", () => {
  test("each harness lands in the group of its next step", () => {
    const groups = groupForOnboarding([rustcode, base, claude, gemini, opencode], none);
    expect(groups.ready.map((h) => h.id)).toEqual(["codex", "opencode"]);
    expect(groups.pending.map((h) => h.id)).toEqual(["claude-code"]);
    expect(groups.install.map((h) => h.id)).toEqual(["gemini"]);
  });

  test("a signed-in account makes a signed-out harness ready", () => {
    const withAccount: Harness = {
      ...claude,
      accounts: [{ id: "work", name: "Work", config_dir: "/w", auth: "ok" }],
    };
    expect(harnessStage(withAccount, null)).toBe("ready");
    expect(verifiedReady(withAccount, null)).toBe(true);
  });

  test("a check's result wins over what detection said", () => {
    expect(harnessStage(base, { state: "error", text: "boom" })).toBe("attention");
    expect(harnessStage(base, { state: "needs_login", text: "Needs sign-in" })).toBe("signin");
    expect(harnessStage(opencode, { state: "ready", text: "Ready" })).toBe("ready");
    expect(harnessStage({ ...base, error: "spawn failed" }, null)).toBe("attention");
    expect(harnessStage(base, { state: "error", text: "Claude Code needs you to sign in first." })).toBe(
      "signin",
    );
    expect(harnessStage(base, { state: "error", text: "Not logged in · Please run /login" })).toBe("signin");
  });

  test("only harnesses known to be signed in turn on by themselves", () => {
    const turned = harnessesToTurnOn(snap([rustcode, base, claude, opencode]), none, new Set());
    expect(turned.map((h) => h.id)).toEqual(["codex"]);
    expect(harnessesToTurnOn(snap([base]), none, new Set(["codex"]))).toEqual([]);
    expect(harnessesToTurnOn(snap([{ ...base, enabled: true }]), none, new Set())).toEqual([]);
  });
});

describe("onboarding gates", () => {
  test("continue waits for something a thread can start on", () => {
    const s = snap([base, claude, gemini]);
    expect(continueBlocker(s, groupForOnboarding(s.harnesses, none), none)).toBe(
      "Turn on a harness to continue.",
    );
    const signedOut = snap([claude, gemini]);
    expect(continueBlocker(signedOut, groupForOnboarding(signedOut.harnesses, none), none)).toBe(
      "Sign in to Claude Code to continue.",
    );
    const bare = snap([gemini]);
    expect(continueBlocker(bare, groupForOnboarding(bare.harnesses, none), none)).toBe(
      "Install a harness to continue.",
    );
    const on = snap([{ ...base, enabled: true }]);
    expect(continueBlocker(on, groupForOnboarding(on.harnesses, none), none)).toBeNull();
  });

  test("setup never suggests a harness that is off", () => {
    expect(
      setupDefault(
        snap([
          { ...base, enabled: true },
          { ...claude, auth: "ok" },
        ]),
        none,
      ).harness,
    ).toBe("codex");
    expect(setupDefault(snap([{ ...claude, auth: "ok", enabled: true }, base]), none).harness).toBe(
      "claude-code",
    );
  });

  test("a harness whose check asked for a sign-in is not offered", () => {
    const s = snap([{ ...base, enabled: true }]);
    const failed = () => ({ state: "error" as const, text: "needs you to sign in first" });
    expect(defaultChoices(s, failed)).toEqual([]);
    expect(continueBlocker(s, groupForOnboarding(s.harnesses, failed), failed)).toBe(
      "Sign in to Codex to continue.",
    );
  });

  test("a verified agent takes priority over an unknown login", () => {
    const s = snap([
      { ...claude, enabled: true, auth: "unknown" },
      { ...base, enabled: true },
    ]);
    expect(setupDefault(s, none).harness).toBe("codex");
  });

  test("startup errors offer a retry instead of a login", () => {
    const s = snap([{ ...base, enabled: true, error: "Process exited" }]);
    expect(continueBlocker(s, groupForOnboarding(s.harnesses, none), none)).toBe(
      "Check Codex again or choose another harness.",
    );
  });

  test("the defaults page offers only harnesses a thread can start on", () => {
    const s = snap([{ ...base, enabled: true }, { ...claude, enabled: true }, opencode, gemini]);
    expect(defaultChoices(s, none).map((h) => h.id)).toEqual(["codex"]);
  });
});

describe("install and labels", () => {
  test("package-manager hints run as words; shell scripts are copied", () => {
    expect(installWords("brew install codex")).toEqual(["brew", "install", "codex"]);
    expect(installWords("npm install -g @openai/codex")).toEqual(["npm", "install", "-g", "@openai/codex"]);
    expect(installWords("curl -fsSL https://opencode.ai/install | bash")).toBeNull();
    expect(installWords("irm 'https://cursor.com/install?win32=true' | iex")).toBeNull();
    expect(installWords("sudo apt install gh")).toBeNull();
    expect(installWords(undefined)).toBeNull();
  });

  test("the status line names the next step", () => {
    expect(stageLabel({ ...base, version: "0.1" }, "ready", undefined)).toBe("Ready · 0.1");
    expect(stageLabel(claude, "signin", undefined)).toBe("Signed out");
    const two = [
      { id: "a", name: "A", config_dir: "/a", auth: "ok" as const },
      { id: "b", name: "B", config_dir: "/b", auth: "ok" as const },
    ];
    expect(stageLabel({ ...base, version: "0.1", accounts: two }, "ready", undefined)).toBe("2 accounts");
    expect(stageLabel(claude, "signin", "signin")).toBe("Waiting for sign-in…");
    expect(stageLabel(gemini, "install", "install")).toBe("Waiting for install…");
  });
});
