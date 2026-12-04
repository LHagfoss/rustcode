import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { Machine } from "../state/machines";
import { MachinesView, PeerLine } from "./MachinesView";

const LAN = { kind: "lan", address: "192.168.1.20:17879", encrypted: false };
const ONLINE_STUDIO: Machine = {
  id: "studio",
  name: "Studio",
  platform: "macos",
  version: "1.62.0",
  routes: [LAN],
  route: { ...LAN, probe: { outcome: "reachable", latencyMs: 4, detail: null, at: "2026-12-04T10:00:00Z" } },
  state: "connected",
  detail: null,
  hint: null,
  retryInSecs: null,
  addedAt: "2026-11-02T09:00:00Z",
  lastConnectedAt: "2026-12-04T10:00:00Z",
};

function renderPeer(machine: Machine, count = 3, local = "1.62.0"): string {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <ul>
        <PeerLine machine={machine} count={count} now={Date.parse("2026-12-04T10:05:00Z")} local={local} />
      </ul>
    </Tooltip.Provider>,
  );
}

describe("MachinesView", () => {
  test("connected peer row shows route latency, thread count, New thread, and Settings", () => {
    const html = renderPeer(ONLINE_STUDIO);
    expect(html).toContain("Online");
    expect(html).toContain("LAN · Unencrypted · 4 ms · 3 threads");
    expect(html).toContain('aria-label="New thread on Studio"');
    expect(html).toContain('aria-label="Settings for Studio"');
  });

  test("paused connected peer hides New thread and marks Paused", () => {
    const html = renderPeer({ ...ONLINE_STUDIO, paused: true });
    expect(html).toContain("Paused");
    expect(html).not.toContain('aria-label="New thread on Studio"');
  });

  test("outdated connected peer shows Outdated chip and inline Update button", () => {
    const html = renderPeer({ ...ONLINE_STUDIO, version: "1.60.0" }, 2, "1.62.0");
    expect(html).toContain("Outdated");
    expect(html).toContain(">Update</button>");
  });

  test("offline reconnecting peer shows route summary and Retry now action", () => {
    const html = renderPeer({ ...ONLINE_STUDIO, state: "offline", retryInSecs: 10 });
    expect(html).toContain("Reconnecting");
    expect(html).toContain(">Retry now</button>");
    expect(html).toContain("192.168.1.20:17879 · LAN · Unencrypted");
  });

  test("needsPairing peer offers prominent Pair again action", () => {
    const html = renderPeer({ ...ONLINE_STUDIO, state: "needsPairing" });
    expect(html).toContain("Needs pairing");
    expect(html).toContain(">Pair again</button>");
    expect(html).toContain("data-prominent");
  });

  test("stopped peer offers prominent Connect action", () => {
    const html = renderPeer({ ...ONLINE_STUDIO, state: "stopped" });
    expect(html).toContain("Not connected");
    expect(html).toContain(">Connect</button>");
    expect(html).toContain("data-prominent");
  });

  test("renders Add machine button and empty-fleet onboarding row", () => {
    const html = renderToStaticMarkup(
      <Tooltip.Provider>
        <MachinesView />
      </Tooltip.Provider>,
    );
    expect(html).toContain("Add machine");
    expect(html).toContain("Connect another machine");
  });
});
