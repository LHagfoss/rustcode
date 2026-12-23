import { describe, expect, test } from "bun:test";
import {
  type AppEscapeState,
  appEscapeAction,
  type EscapeKeyEventLike,
  type EscapeTargetLike,
  isEditableEscapeTarget,
} from "./appEscape";

function makeTarget({
  inputType,
  editableAncestor = false,
  isContentEditable = false,
}: {
  inputType?: string;
  editableAncestor?: boolean;
  isContentEditable?: boolean;
} = {}): EscapeTargetLike {
  const target: EscapeTargetLike = {
    isContentEditable,
    closest(selector: string) {
      if (selector === "input") {
        return inputType !== undefined ? { type: inputType } : null;
      }
      return editableAncestor ? target : null;
    },
  };
  return target;
}

function escapeEvent(overrides: Partial<EscapeKeyEventLike> = {}): EscapeKeyEventLike {
  return {
    key: "Escape",
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: makeTarget(),
    ...overrides,
  };
}

function appState(overrides: Partial<AppEscapeState> = {}): AppEscapeState {
  return {
    settings: "appearance",
    view: { kind: "chat" },
    onboardingOpen: false,
    switcherOpen: false,
    grant: null,
    confirm: null,
    ...overrides,
  };
}

describe("isEditableEscapeTarget", () => {
  test("allows non-text inputs such as range sliders, radios and checkboxes", () => {
    for (const inputType of ["range", "RANGE", "radio", "checkbox", "button", "submit", "reset", "image"]) {
      expect(isEditableEscapeTarget(makeTarget({ inputType }))).toBe(false);
    }
  });

  test("treats text inputs, textareas, selects and contenteditable as editable", () => {
    for (const inputType of ["text", "", "search", "email", "number", "password", "url", "color", "date"]) {
      expect(isEditableEscapeTarget(makeTarget({ inputType }))).toBe(true);
    }
    expect(isEditableEscapeTarget(makeTarget({ editableAncestor: true }))).toBe(true);
    expect(isEditableEscapeTarget(makeTarget({ isContentEditable: true }))).toBe(true);
  });

  test("handles non-element targets safely", () => {
    expect(isEditableEscapeTarget(null)).toBe(false);
    expect(isEditableEscapeTarget({} as EventTarget)).toBe(false);
  });
});

describe("appEscapeAction", () => {
  test("closes Settings when focus is on a range slider, radio, checkbox or nav button", () => {
    expect(appEscapeAction(escapeEvent({ target: makeTarget({ inputType: "range" }) }), appState())).toBe(
      "close-settings",
    );
    expect(appEscapeAction(escapeEvent({ target: makeTarget({ inputType: "radio" }) }), appState())).toBe(
      "close-settings",
    );
    expect(appEscapeAction(escapeEvent({ target: makeTarget({ inputType: "checkbox" }) }), appState())).toBe(
      "close-settings",
    );
    expect(appEscapeAction(escapeEvent({ target: makeTarget() }), appState({ settings: "machines" }))).toBe(
      "close-settings",
    );
  });

  test("keeps Settings open when an active text input or editor has focus", () => {
    expect(
      appEscapeAction(escapeEvent({ target: makeTarget({ inputType: "text" }) }), appState()),
    ).toBeNull();
    expect(
      appEscapeAction(escapeEvent({ target: makeTarget({ inputType: "search" }) }), appState()),
    ).toBeNull();
    expect(
      appEscapeAction(escapeEvent({ target: makeTarget({ editableAncestor: true }) }), appState()),
    ).toBeNull();
  });

  test("preserves nested menus, dialogs and shortcut capture that preventDefault", () => {
    expect(appEscapeAction(escapeEvent({ defaultPrevented: true }), appState())).toBeNull();
    expect(
      appEscapeAction(
        escapeEvent({ defaultPrevented: true, target: makeTarget({ inputType: "range" }) }),
        appState(),
      ),
    ).toBeNull();
  });

  test("keeps Settings open while higher-priority overlays are open", () => {
    expect(appEscapeAction(escapeEvent(), appState({ onboardingOpen: true }))).toBeNull();
    expect(appEscapeAction(escapeEvent(), appState({ switcherOpen: true }))).toBeNull();
    expect(appEscapeAction(escapeEvent(), appState({ grant: { id: "g1" } }))).toBeNull();
    expect(appEscapeAction(escapeEvent(), appState({ confirm: { title: "Delete" } }))).toBeNull();
  });

  test("ignores non-Escape and modified Escape presses", () => {
    expect(appEscapeAction(escapeEvent({ key: "Enter" }), appState())).toBeNull();
    expect(appEscapeAction(escapeEvent({ metaKey: true }), appState())).toBeNull();
    expect(appEscapeAction(escapeEvent({ ctrlKey: true }), appState())).toBeNull();
    expect(appEscapeAction(escapeEvent({ altKey: true }), appState())).toBeNull();
  });

  test("returns to chat from non-chat views when Settings is closed", () => {
    expect(
      appEscapeAction(
        escapeEvent({ target: makeTarget({ inputType: "range" }) }),
        appState({ settings: null, view: { kind: "machines" } }),
      ),
    ).toBe("back-to-chat");
    expect(appEscapeAction(escapeEvent(), appState({ settings: null, view: { kind: "chat" } }))).toBeNull();
    expect(
      appEscapeAction(
        escapeEvent({ target: makeTarget({ inputType: "text" }) }),
        appState({ settings: null, view: { kind: "review" } }),
      ),
    ).toBeNull();
  });
});
