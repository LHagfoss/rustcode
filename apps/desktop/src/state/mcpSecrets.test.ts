import { expect, test } from "bun:test";
import type { McpServer } from "../ui/capabilitiesData";
import { buildMcpSecretChange, mcpSecretRows, validateMcpSecretRows } from "./mcpSecrets";

const server = (over: Partial<McpServer> = {}): McpServer => ({
  name: "daily",
  transport: "stdio",
  target: "npx -y daily-mcp",
  enabled: true,
  scope: "user",
  connection: "connected",
  tools: [],
  toolCount: 0,
  envKeys: ["DAILY_DEV_API_KEY", "OLD"],
  headerKeys: [],
  copyTarget: ["npx", "-y", "daily-mcp"],
  ...over,
});

test("saved env values are retained when unchanged and replaced when typed", () => {
  const current = server();
  const rows = mcpSecretRows(current);
  expect(rows).toEqual([
    { name: "DAILY_DEV_API_KEY", value: "" },
    { name: "OLD", value: "" },
  ]);
  expect(buildMcpSecretChange(current, rows)).toEqual({
    env: [],
    retain_env: ["DAILY_DEV_API_KEY", "OLD"],
  });
  expect(
    buildMcpSecretChange(current, [
      { name: "DAILY_DEV_API_KEY", value: "fresh" },
      { name: "OLD", value: "" },
      { name: "NEW", value: "value" },
    ]),
  ).toEqual({
    env: ["DAILY_DEV_API_KEY=fresh", "NEW=value"],
    retain_env: ["OLD"],
  });
  expect(buildMcpSecretChange(current, [])).toEqual({ env: [], retain_env: [] });
});

test("headers use their own syntax for http servers", () => {
  const current = server({
    transport: "http",
    envKeys: [],
    headerKeys: ["Authorization"],
  });
  expect(
    buildMcpSecretChange(current, [
      { name: "Authorization", value: "" },
      { name: "X-Team", value: "core" },
    ]),
  ).toEqual({ headers: ["X-Team: core"], retain_headers: ["Authorization"] });
});

test("a new name needs a value and names are checked", () => {
  const current = server();
  expect(
    validateMcpSecretRows(current, [
      { name: "DAILY_DEV_API_KEY", value: "" },
      { name: "NEW", value: "" },
      { name: "", value: "x" },
      { name: "API-KEY", value: "x" },
      { name: "DAILY_DEV_API_KEY", value: "dup" },
    ]),
  ).toEqual([
    undefined,
    "Enter a value.",
    "Name the variable.",
    "Use letters, digits and underscores, starting with a letter or underscore.",
    "Each name appears once.",
  ]);
});
