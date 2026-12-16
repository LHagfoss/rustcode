import type { JsonObject } from "../acp/jsonrpc";
import type { McpServer } from "../ui/capabilitiesData";

export interface McpSecretRow {
  name: string;
  value: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export const isHeaderMcp = (server: McpServer) => server.transport === "http";

export function mcpSecretKeys(server: McpServer): string[] {
  return isHeaderMcp(server) ? server.headerKeys : server.envKeys;
}

export function mcpSecretRows(server: McpServer): McpSecretRow[] {
  return mcpSecretKeys(server).map((name) => ({ name, value: "" }));
}

export function validateMcpSecretRows(server: McpServer, rows: McpSecretRow[]): (string | undefined)[] {
  const saved = new Set(mcpSecretKeys(server));
  const seen = new Set<string>();
  const http = isHeaderMcp(server);
  return rows.map((row) => {
    const name = row.name.trim();
    if (!name) return http ? "Name the header." : "Name the variable.";
    if (http ? !HEADER_NAME.test(name) : !ENV_NAME.test(name))
      return http
        ? "Use letters, digits and dashes for a header name."
        : "Use letters, digits and underscores, starting with a letter or underscore.";
    const key = http ? name.toLowerCase() : name;
    if (seen.has(key)) return "Each name appears once.";
    seen.add(key);
    if (!row.value && !saved.has(name)) return "Enter a value.";
    return undefined;
  });
}

export function buildMcpSecretChange(server: McpServer, rows: McpSecretRow[]): JsonObject {
  const http = isHeaderMcp(server);
  const saved = new Set(mcpSecretKeys(server));
  const lines: string[] = [];
  const retain: string[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) continue;
    if (!row.value && saved.has(name)) retain.push(name);
    else lines.push(http ? `${name}: ${row.value}` : `${name}=${row.value}`);
  }
  return http ? { headers: lines, retain_headers: retain } : { env: lines, retain_env: retain };
}
