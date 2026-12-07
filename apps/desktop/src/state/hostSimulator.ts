/**
 * `simulator_*` calls a thread sends with `machine`: the engine running the
 * thread forwards them here, and the app passes each to the named machine's
 * engine (`_rustcode/simulator/call`), which runs it on its own simulators
 * and emulators (`docs/simulators.md`).
 */

import { type JsonObject, str } from "../acp/jsonrpc";
import { checkedMachine, machineFields, requestOn } from "./hostMachines";
import { failure, failureJson, isFailure } from "./orchestration";
import type { SimulatorTool } from "./orchestrationCalls";
import { errorText } from "./store";

export const SIMULATOR_CALL = "_rustcode/simulator/call";
/** A boot waits for the device to come up. */
const SIMULATOR_CALL_TIMEOUT_MS = 300_000;

/** Run one `simulator_*` call on the machine it names. */
export async function runSimulatorTool(
  call: { simulatorTool: SimulatorTool; args: JsonObject; machine?: string },
  callerHost: string,
): Promise<JsonObject> {
  const machine = checkedMachine(call.machine, callerHost);
  if (isFailure(machine)) return failureJson(machine);
  const args: JsonObject = {};
  for (const [key, value] of Object.entries(call.args)) if (key !== "machine") args[key] = value;
  try {
    const answer = await requestOn<JsonObject>(
      machine.host,
      SIMULATOR_CALL,
      { tool: call.simulatorTool, args },
      SIMULATOR_CALL_TIMEOUT_MS,
    );
    const error = str(answer.error);
    if (error) return failureJson(failure("failed", error));
    return { ...answer, ...machineFields(machine) };
  } catch (error) {
    const text = errorText(error);
    const outdated = /method not found/i.test(text);
    return failureJson(
      failure(
        "failed",
        outdated ? `RustCode on ${machine.name} is too old for simulator tools; update it there.` : text,
      ),
    );
  }
}
