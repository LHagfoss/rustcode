import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { Machine } from "../state/machines";
import { MachineConnectionNotice } from "./MachineConnectionNotice";

const LAN = { kind: "lan", address: "192.168.1.31:17879", encrypted: false };
const BASE: Machine = {
  id: "gw-1",
  name: "Studio",
  platform: "macos",
  version: "1.62.0",
  routes: [LAN],
  route: LAN,
  state: "offline",
  detail: null,
  hint: null,
  retryInSecs: null,
  addedAt: "2026-11-02T09:00:00+00:00",
  lastConnectedAt: "2026-12-04T10:00:00+00:00",
};

function render(props: Parameters<typeof MachineConnectionNotice>[0]): string {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <MachineConnectionNotice {...props} />
    </Tooltip.Provider>,
  );
}

describe("MachineConnectionNotice", () => {
  test("shows Reconnect and Machine settings for an offline machine", () => {
    const html = render({
      machine: BASE,
      since: "10:00",
      reconnecting: false,
      hasCopy: true,
      unsynced: false,
    });
    expect(html).toContain("Studio is offline");
    expect(html).not.toContain("since 10:00");
    expect(html).toContain("Reconnect");
    expect(html).toContain('aria-label="Settings for Studio"');
  });

  test("shows Retry now while automatically reconnecting", () => {
    const html = render({
      machine: { ...BASE, retryInSecs: 12 },
      reconnecting: true,
      hasCopy: true,
      unsynced: false,
    });
    expect(html).toContain("Reconnecting to Studio…");
    expect(html).toContain("Retry now");
  });

  test("shows Pair again when pairing was revoked", () => {
    const html = render({
      machine: { ...BASE, state: "needsPairing" },
      reconnecting: false,
      hasCopy: true,
      unsynced: false,
      waitingFor: "approval",
    });
    expect(html).toContain("Pair again");
    expect(html).toContain('aria-label="Connection details"');
    expect(html).toContain("It is waiting for your approval there.");
  });

  test("shows Connect for a manually disconnected machine", () => {
    const html = render({
      machine: { ...BASE, state: "stopped" },
      reconnecting: false,
      hasCopy: false,
      unsynced: true,
    });
    expect(html).toContain("Connect");
    expect(html).toContain('aria-label="Connection details"');
    expect(html).toContain("Your change to it syncs then.");
  });
});
