import { expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { UpdateInfo } from "../lib/updater";
import { APP_VERSION } from "../state/store";
import { SidebarFooter } from "./SidebarFooter";
import { resolveUpdateButtonView } from "./SidebarUpdateButton";

const OFFER: UpdateInfo = {
  current: "1.64.1",
  latest: "1.65.0",
  available: true,
  canInstall: true,
  installNote: null,
  development: false,
  page: null,
  channels: ["stable", "beta"],
  channel: "stable",
};

test("footer renders Settings and Statistics controls", () => {
  const html = renderToStaticMarkup(
    <Tooltip.Provider>
      <SidebarFooter />
    </Tooltip.Provider>,
  );
  expect(html).toContain('aria-label="Settings"');
  expect(html).toContain('aria-label="Statistics"');
  expect(html).toContain(`v${APP_VERSION}`);
});

test("update button hides when updates are unavailable and no release is offered", () => {
  expect(
    resolveUpdateButtonView({
      info: null,
      channel: "stable",
      checking: false,
      checkError: null,
      install: { phase: "idle" },
      busy: null,
      resume: false,
      canCheck: false,
    }),
  ).toBeNull();
});

test("update button shows idle check action on desktop when up to date", () => {
  const view = resolveUpdateButtonView({
    info: { ...OFFER, available: false, latest: null },
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "idle" },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(view?.phase).toBe("idle");
  expect(view?.label).toBe("Check for updates");
  expect(view?.disabled).toBe(false);
});

test("update button shows available, installing, waiting, and failed states", () => {
  const available = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "idle" },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(available?.phase).toBe("available");
  expect(available?.label).toBe("Update to 1.65.0");

  const installing = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: {
      phase: "installing",
      progress: { phase: "downloading", received: 5_000_000, total: 10_000_000 },
    },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(installing?.phase).toBe("installing");
  expect(installing?.disabled).toBe(true);
  expect(installing?.fraction).toBe(0.5);

  const waiting = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "waiting", reason: "whenIdle" },
    busy: "1 thread working",
    resume: false,
    canCheck: true,
  });
  expect(waiting?.phase).toBe("waiting");
  expect(waiting?.tooltip).toContain("1 thread working");

  const failed = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "failed", error: "network error" },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(failed?.phase).toBe("failed");
  expect(failed?.label).toBe("Retry update to 1.65.0");
});
