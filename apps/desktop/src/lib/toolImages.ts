import { arr, type Json, type JsonObject, obj, str } from "../acp/jsonrpc";
import { type McpApp, toolCallApp } from "./mcpApp";

/**
 * A picture a tool call returned, such as an MCP tool's screenshot. `src` is a data URL when the
 * harness sent the bytes live; `path` names the file the engine kept it in when a replay sends
 * only its `file://` URI, read back with `state/attachmentImages.ts`.
 */
export type ToolImage = { src: string; path?: undefined } | { path: string; src?: undefined };

/** Pictures one call keeps; a call that returns more shows these. */
export const MAX_TOOL_IMAGES = 8;

function imageOf(block: JsonObject | undefined): ToolImage | undefined {
  if (!block) return undefined;
  const type = str(block.type);
  if (type === "image") {
    const data = str(block.data);
    const mimeType = str(block.mimeType);
    if (data && mimeType?.startsWith("image/")) return { src: `data:${mimeType};base64,${data}` };
    const uri = str(block.uri);
    if (uri?.startsWith("file://")) return { path: decodeURI(uri.slice("file://".length)) };
    return undefined;
  }
  if (type === "inputImage" || type === "input_image") {
    const url = str(block.imageUrl) ?? str(block.image_url);
    if (url?.startsWith("data:image/")) return { src: url };
  }
  return undefined;
}

/**
 * The pictures a `tool_call` or `tool_call_update` carries: image blocks in its content (Claude
 * Code, and every replay), or in the MCP result Codex puts in `rawOutput`.
 */
export function toolImages(update: JsonObject): ToolImage[] | undefined {
  const fromContent = arr(update.content).map((entry) => obj(obj(entry)?.content));
  const raw = update.rawOutput;
  const fromRaw = (Array.isArray(raw) ? raw : arr(obj(raw)?.content)).map(obj);
  const images = [...fromContent, ...fromRaw]
    .map(imageOf)
    .filter((image): image is ToolImage => image !== undefined)
    .slice(0, MAX_TOOL_IMAGES);
  return images.length ? images : undefined;
}

/** What a call's result shows besides its text: an MCP App and its pictures. */
export function toolMedia(update: JsonObject): { app?: McpApp; images?: ToolImage[] } {
  return { app: toolCallApp(update.content as Json | undefined), images: toolImages(update) };
}
