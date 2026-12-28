import { expect, test } from "bun:test";
import {
  APPEARANCE,
  appearanceChange,
  portableAppearance,
  receiveAppearance,
  setAppearanceSync,
} from "./appearanceSync";
import { PREF, readPref, writePref } from "./sidebarPrefs";

test("appearance skips old servers, unchanged values and local overrides", () => {
  const original = portableAppearance();
  const enabled = readPref(PREF.syncAppearance, true);
  try {
    writePref(PREF.syncAppearance, true);
    expect(appearanceChange({})).toEqual({});
    expect(appearanceChange({ [APPEARANCE]: original })).toEqual({});
    expect(appearanceChange({ [APPEARANCE]: {} })).toEqual({ [APPEARANCE]: original });
    setAppearanceSync(false);
    const incoming = {
      ...original,
      working: !original.working,
      chatWidth: original.chatWidth === "full" ? "wide" : "full",
    };
    receiveAppearance(incoming);
    expect(portableAppearance()).toEqual(original);
    expect(appearanceChange({ [APPEARANCE]: {} })).toEqual({});
    setAppearanceSync(true);
    expect(portableAppearance()).toEqual(incoming);
    receiveAppearance({ chatWidth: "bad", themeActive: "../folder", working: "no" });
    expect(portableAppearance()).toEqual(incoming);
  } finally {
    writePref(PREF.syncAppearance, true);
    receiveAppearance(original);
    receiveAppearance({});
    setAppearanceSync(enabled);
  }
});
