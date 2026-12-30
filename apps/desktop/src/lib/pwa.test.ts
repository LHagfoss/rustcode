import { describe, expect, it } from "bun:test";
import { resolveWebSurface, shouldRegisterServiceWorker, webSurfaceUrl } from "./pwa";

describe("resolveWebSurface", () => {
  it("always chooses desktop inside Tauri", () => {
    expect(
      resolveWebSurface({
        tauri: true,
        search: "?view=mobile",
        pathname: "/m",
        stored: "mobile",
        viewportWidth: 390,
      }),
    ).toBe("desktop");
  });

  it("honours explicit query override first", () => {
    expect(
      resolveWebSurface({
        tauri: false,
        search: "?view=mobile",
        pathname: "/desk/",
        stored: "desktop",
        viewportWidth: 1440,
      }),
    ).toBe("mobile");
    expect(
      resolveWebSurface({
        tauri: false,
        search: "?view=desktop",
        pathname: "/m",
        stored: "mobile",
        viewportWidth: 390,
      }),
    ).toBe("desktop");
  });

  it("honours /desk and /m paths before stored preference", () => {
    expect(
      resolveWebSurface({
        tauri: false,
        search: "",
        pathname: "/desk/settings",
        stored: "mobile",
        viewportWidth: 390,
      }),
    ).toBe("desktop");
    expect(
      resolveWebSurface({
        tauri: false,
        search: "",
        pathname: "/m/thread",
        stored: "desktop",
        viewportWidth: 1440,
      }),
    ).toBe("mobile");
  });

  it("falls back to stored preference and then viewport width", () => {
    expect(
      resolveWebSurface({
        tauri: false,
        search: "",
        pathname: "/",
        stored: "desktop",
        viewportWidth: 390,
      }),
    ).toBe("desktop");
    expect(
      resolveWebSurface({
        tauri: false,
        search: "",
        pathname: "/",
        stored: null,
        viewportWidth: 390,
      }),
    ).toBe("mobile");
    expect(
      resolveWebSurface({
        tauri: false,
        search: "",
        pathname: "/",
        stored: null,
        viewportWidth: 1024,
      }),
    ).toBe("desktop");
  });
});

describe("webSurfaceUrl", () => {
  it.each([
    ["/m", "desktop", "/desk?view=desktop"],
    ["/desk", "mobile", "/m?view=mobile"],
    ["/?view=mobile", "desktop", "/?view=desktop"],
    ["/desk/thread?view=mobile&other=1#notes", null, "/thread?other=1#notes"],
    ["/?other=1#notes", "mobile", "/?other=1&view=mobile#notes"],
  ] as const)("switches %s to %s", (path, surface, expected) => {
    const url = webSurfaceUrl(new URL(path, "https://rc.example.com"), surface);
    expect(url.href).toBe(`https://rc.example.com${expected}`);
  });
});

describe("shouldRegisterServiceWorker", () => {
  it("registers on production HTTPS and localhost web builds only", () => {
    expect(
      shouldRegisterServiceWorker({
        tauri: false,
        dev: false,
        protocol: "https:",
        hostname: "rc.example.com",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      shouldRegisterServiceWorker({
        tauri: false,
        dev: false,
        protocol: "http:",
        hostname: "127.0.0.1",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      shouldRegisterServiceWorker({
        tauri: true,
        dev: false,
        protocol: "https:",
        hostname: "tauri.localhost",
        hasServiceWorker: true,
      }),
    ).toBe(false);
    expect(
      shouldRegisterServiceWorker({
        tauri: false,
        dev: true,
        protocol: "http:",
        hostname: "localhost",
        hasServiceWorker: true,
      }),
    ).toBe(false);
    expect(
      shouldRegisterServiceWorker({
        tauri: false,
        dev: false,
        protocol: "http:",
        hostname: "192.168.1.5",
        hasServiceWorker: true,
      }),
    ).toBe(false);
  });
});
