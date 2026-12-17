// Settings › Appearance › Sidebar rows: the sidebar's density, the same stored preference ⌘K's
// "Sidebar: Compact rows" toggles (state/sidebarPrefs.ts), so both stay in step.

import { pickBannerImage } from "../lib/banner";
import {
  PREF,
  SETTLE_AFTER_CHOICES,
  SETTLE_AFTER_DEFAULT_DAYS,
  SIDEBAR_DENSITIES,
  settleAfterDays,
  usePref,
  useSidebarDensity,
} from "../state/sidebarPrefs";
import { Switch } from "./primitives";
import { Action, Choice, Row } from "./settingsKit";

export function SidebarDensitySetting() {
  const [density, setDensity] = useSidebarDensity();
  return (
    <Row
      title="Sidebar rows"
      reset={density !== "detailed" ? () => setDensity("detailed") : undefined}
      subtitle="Cards show the project, status and where the thread runs. Hover for the model. Compact shows one line."
    >
      <Choice
        label="Sidebar rows"
        value={density}
        onChange={setDensity}
        options={SIDEBAR_DENSITIES.map((d) => ({ value: d.id, label: d.label }))}
      />
    </Row>
  );
}

/** Settings › Appearance › Sidebar toolbar: the search, sort and New thread row over the list. */
export function SidebarToolbarSetting() {
  const [on, setOn] = usePref(PREF.toolbar, true);
  return (
    <Row
      title="Sidebar toolbar"
      reset={on ? undefined : () => setOn(true)}
      subtitle="New thread, search and the other actions above the thread list. ⌘K has them too."
    >
      <Switch label="Sidebar toolbar" checked={on} onChange={setOn} />
    </Row>
  );
}

/** Settings › General › Settle idle threads: how long a thread rests before Settled takes it. */
export function SettleAfterSetting() {
  const [raw, setDays] = usePref<number>(PREF.settleAfterDays, SETTLE_AFTER_DEFAULT_DAYS);
  const days = settleAfterDays(raw);
  return (
    <Row
      title="Settle idle threads"
      reset={days !== SETTLE_AFTER_DEFAULT_DAYS ? () => setDays(SETTLE_AFTER_DEFAULT_DAYS) : undefined}
      subtitle="An untouched thread moves to Settled after this long. A thread waiting for review stays."
    >
      <Choice
        label="Settle idle threads"
        value={String(days)}
        onChange={(value) => setDays(Number(value))}
        options={SETTLE_AFTER_CHOICES.map((c) => ({ value: String(c.days), label: c.label }))}
      />
    </Row>
  );
}

export function SidebarBannerSetting() {
  const [mode, setMode] = usePref<string>(PREF.banner, "default");
  const [image, setImage] = usePref(PREF.bannerImage, "");
  const choose = async () => {
    const data = await pickBannerImage();
    if (!data) return;
    setImage(data);
    setMode("custom");
  };
  return (
    <>
      <Row
        title="Sidebar banner"
        subtitle="Show a picture above the thread list."
        reset={mode === "default" ? undefined : () => setMode("default")}
      >
        <Choice
          label="Sidebar banner"
          value={mode}
          options={[
            { value: "default", label: "Default" },
            { value: "custom", label: "Custom" },
            { value: "off", label: "Off" },
          ]}
          onChange={(value) => (value === "custom" && !image ? void choose() : setMode(value))}
        />
      </Row>
      {image && (
        <Row title="Custom sidebar image">
          <Action
            onClick={() => {
              setImage("");
              if (mode === "custom") setMode("default");
            }}
          >
            Remove
          </Action>
          <Action onClick={() => void choose()}>Change image</Action>
        </Row>
      )}
    </>
  );
}
