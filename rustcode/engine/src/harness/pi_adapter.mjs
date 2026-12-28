import { realpathSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";

if (isMainThread && /(?:pi-acp|index\.js)$/.test(process.argv[1] ?? "")) {
  const entry = realpathSync(process.argv[1]);
  if (entry?.replaceAll("\\", "/").endsWith("/node_modules/pi-acp/dist/index.js")) {
    register(import.meta.url, { data: pathToFileURL(entry).href });
  }
}

let adapterUrl;
export function initialize(url) {
  adapterUrl = url;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url !== adapterUrl) return result;

  const source = turnErrors(toolNames(compactionUpdates(result.source.toString())));
  const initialize = "  async initialize(params) {";
  const protocol = "      protocolVersion: requested === supportedVersion ? requested : supportedVersion,";
  if (!source.includes(initialize) || !source.includes(protocol) || source.includes("async extMethod(")) {
    return { ...result, source };
  }
  return {
    ...result,
    source: source.replace(initialize, `  async extMethod(method, params) {
    if (method !== "_session/steering") throw RequestError3.methodNotFound(method);
    const session = this.sessions.maybeGet(params.sessionId);
    if (!session?.pendingTurn || session.cancelRequested) {
      return { outcome: "promptRequired", reason: "noRunningTurn" };
    }
    const { message, images } = promptToPiMessage(params.prompt);
    const response = await session.proc.request({ type: "steer", message, images });
    if (!response.success) throw RequestError3.internalError({}, response.error);
    return { outcome: "injected" };
  }
${initialize}`).replace(protocol, `${protocol}
      _meta: { steering: { supported: true } },`),
  };
}

function compactionUpdates(source) {
  const update = (phase, text) => `{
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: ${text} },
    _meta: { rustcode: { kind: "compaction", version: 1, phase: "${phase}" } }
  }`;
  const started = update("started", '"Compacting context…"');
  const completed = update("completed", '"Context compacted."');
  const failed = update("failed", 'ev.errorMessage ? "Context compaction failed: " + ev.errorMessage : "Context compaction failed."');
  return source
    .replace('      const trimmed = message.trim();', () => `      const firstText = params.prompt[0]?.type === "text" ? params.prompt[0].text.trim() : "";
      const trimmed = /^\\/compact(?:\\s|$)/.test(firstText)
        ? firstText.replace(/^\\/compact\\s+/, "/compact ")
        : message.trim();`)
    .replace(/        const res = await session\.proc\.compact\(customInstructions\);[\s\S]*?(?=        return \{ stopReason: "end_turn" \};)/, () => `        await this.conn.sessionUpdate({ sessionId: session.sessionId, update: ${started} });
        await session.proc.compact(customInstructions);
        await this.conn.sessionUpdate({ sessionId: session.sessionId, update: ${completed} });
`)
    .replace(/case "auto_compaction_start": \{[\s\S]*?(?=      case "auto_compaction_end":)/, () => `case "compaction_start":
      case "auto_compaction_start": {
        if (ev.reason === "manual") break;
        this.emit(${started});
        break;
      }
`)
    .replace(/case "auto_compaction_end": \{[\s\S]*?(?=      case "agent_start":)/, () => `case "compaction_end":
      case "auto_compaction_end": {
        if (ev.reason === "manual") break;
        this.emit(ev.result ? ${completed} : ev.aborted
          ? ${update("skipped", '"Context compaction stopped."')}
          : ${failed});
        break;
      }
`);
}

function toolNames(source) {
  return source
    .replace(
      "      ...params.includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {}",
      () => "      _meta: { ...params.includeTerminal ? bashTerminalInfoMeta(params.toolCallId, this.cwd) : {}, rustcode: { toolName: params.toolName } }",
    )
    .replace(/title: toolName,(\s+)kind: toToolKind\(toolName\),/g, (match, gap) => `${match}${gap}_meta: { rustcode: { toolName } },`);
}

function turnErrors(source) {
  return source
    .replace("  emit(update) {", `  emit(update) {
    if (this.pendingTurn && (update.sessionUpdate === "tool_call" ||
        (update.sessionUpdate === "agent_message_chunk" && update.content?.text?.trim()))) {
      this.pendingTurn.hasOutput = true;
    }`)
    .replace('      case "turn_end": {', `      case "message_end":
      case "turn_end": {
        if (this.pendingTurn && ev.message?.role === "assistant") {
          this.pendingTurn.failure = ev.message.stopReason === "error"
            ? (/API key auth failed|failed to resolve API key/i.test(ev.message.errorMessage)
              ? "Pi could not load the provider API key. Check your credential command or sign in again, then retry."
              : "Pi reported a provider error. Check the provider settings and retry.")
            : null;
        }`)
    .replace("    this.pendingTurn?.resolve(reason);", `    const turn = this.pendingTurn;
    if (turn && !this.cancelRequested && (turn.failure || !turn.hasOutput)) {
      turn.reject(RequestError3.internalError({}, turn.failure || "Pi returned no output. Retry the prompt."));
    } else {
      turn?.resolve(reason);
    }`)
    .replace('    const stopReason = result === "error" ? session.wasCancelRequested() ? "cancelled" : "end_turn" : result;',
      `    if (result === "error" && !session.wasCancelRequested()) {
      throw RequestError3.internalError({}, "Pi could not start the prompt. Check the provider settings and retry.");
    }
    const stopReason = result === "error" ? "cancelled" : result;`);
}
