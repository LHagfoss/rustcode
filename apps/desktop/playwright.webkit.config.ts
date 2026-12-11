import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const port = Number(process.env.E2E_WEBKIT_PORT) || 4175;
const prebuiltDistDir = process.env.E2E_DIST_DIR?.trim();
const webServerCommand = prebuiltDistDir
  ? `bunx vite preview --outDir ${prebuiltDistDir} --host 127.0.0.1 --port ${port} --strictPort`
  : `bunx vite build --outDir dist-e2e-webkit --emptyOutDir --logLevel warn && bunx vite preview --outDir dist-e2e-webkit --host 127.0.0.1 --port ${port} --strictPort`;

export default defineConfig({
  ...base,
  workers: process.env.CI ? 3 : 2,
  outputDir: "test-results-webkit",
  use: {
    ...base.use,
    baseURL: `http://127.0.0.1:${port}`,
    browserName: "webkit",
    launchOptions: {},
  },
  webServer: {
    command: webServerCommand,
    env: { VITE_TRANSPORT: "mock", VITE_MOCK_DELAY_MS: "10" },
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
