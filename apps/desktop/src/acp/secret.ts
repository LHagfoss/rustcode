import { bool, type JsonObject, str } from "./jsonrpc";

export interface SecretRequest {
  receipt?: boolean;
  name: string;
  reason: string;
  destination?: string;
  env: boolean;
  url?: string;
}

/** Only an http(s) link reaches a secret card's "Get it" button. */
export function webLink(url: string | undefined): string | undefined {
  return url && /^https?:\/\/\S+$/i.test(url) ? url : undefined;
}

export function parseSecret(
  meta: JsonObject | undefined,
  input: JsonObject | undefined,
): SecretRequest | undefined {
  return str(meta?.kind) === "secret"
    ? {
        receipt: bool(meta?.secretReceipt),
        name: str(input?.name) ?? "",
        reason: str(input?.reason) ?? "",
        destination: str(input?.destination),
        env: bool(input?.env) ?? false,
        url: webLink(str(input?.url)),
      }
    : undefined;
}
