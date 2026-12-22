"""Compare ACP agents on trusted, disposable fixtures. See docs/benchmarks/acp.md."""
import argparse
import asyncio
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time


async def run_agent(agent, task, folder, allow, result):
    process = await asyncio.create_subprocess_exec(
        *agent["command"], cwd=folder, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, limit=8 << 20,
    )

    async def send(**fields):
        process.stdin.write((json.dumps(dict(jsonrpc="2.0", **fields)) + "\n").encode())
        await process.stdin.drain()

    async def request(number, method, **params):
        await send(id=number, method=method, params=params)
        while line := await process.stdout.readline():
            message = json.loads(line)
            if "method" not in message:
                if message.get("id") != number:
                    raise ValueError("unexpected response id")
                if "error" in message:
                    raise ValueError(f"{method} failed ({message['error']['code']})")
                return message["result"]
            params = message.get("params", {})
            if message["method"] == "session/update":
                kind = params["update"]["sessionUpdate"]
                if kind == "tool_call":
                    result["calls"] += 1
                elif kind == "agent_message_chunk" and "first_text_ms" not in result:
                    result["first_text_ms"] = elapsed()
            elif message["method"] == "session/request_permission":
                choice = next((o for o in params["options"] if o["kind"] == "allow_once"), None)
                outcome = {"outcome": "cancelled"}
                if allow and choice:
                    outcome = {"outcome": "selected", "optionId": choice["optionId"]}
                else:
                    result["denied"] += 1
                await send(id=message["id"], result={"outcome": outcome})
            elif "id" in message:
                await send(id=message["id"], error={"code": -32601, "message": "Unsupported"})
        raise ValueError(f"agent closed during {method}")

    start = time.monotonic()

    def elapsed():
        return round((time.monotonic() - start) * 1000)

    try:
        init = await request(1, "initialize", protocolVersion=1, clientCapabilities={})
        result["version"] = init.get("agentInfo", {}).get("version")
        session = await request(2, "session/new", cwd=str(folder), mcpServers=[])
        sid = session["sessionId"]
        if model := agent.get("model"):
            if any(o["id"] == "model" for o in session.get("configOptions") or []):
                await request(3, "session/set_config_option", sessionId=sid,
                              configId="model", value=model)
            else:
                await request(3, "session/set_model", sessionId=sid, modelId=model)
        result["startup_ms"] = elapsed()
        start = time.monotonic()
        answer = await request(4, "session/prompt", sessionId=sid,
                               prompt=[{"type": "text", "text": task["prompt"]}])
        result.update(turn_ms=elapsed(), stop=answer["stopReason"], usage=answer.get("usage"))
    finally:
        if process.returncode is None:
            process.kill()
        await process.communicate()


async def attempt(agent, task, root, args):
    result = dict(agent=agent["name"], task=task["name"], model=agent.get("model"),
                  calls=0, denied=0, passed=False)
    try:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp).resolve() / "task"
            shutil.copytree(root / task["fixture"], folder, symlinks=True)
            await asyncio.wait_for(run_agent(agent, task, folder, args.allow_once, result),
                                   args.timeout)
            check = await asyncio.create_subprocess_exec(
                *task["check"], cwd=folder, stdin=asyncio.subprocess.DEVNULL, stdout=sys.stderr,
            )
            try:
                result["check_exit"] = await asyncio.wait_for(check.wait(), args.timeout)
            finally:
                if check.returncode is None:
                    check.kill()
                    await check.wait()
            result["passed"] = result["stop"] == "end_turn" and result["check_exit"] == 0
    except (TimeoutError, OSError, ValueError, KeyError) as error:
        result["error"] = type(error).__name__ + " " + str(error)
    return result


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", type=Path)
    parser.add_argument("--timeout", type=float, default=300)
    parser.add_argument("--allow-once", action="store_true")
    parser.add_argument("--run", action="store_true", help="start agents (may spend money)")
    args = parser.parse_args()
    suite = json.loads(args.suite.read_text())
    for task in suite["tasks"]:
        for agent in suite["agents"]:
            if args.run:
                row = await attempt(agent, task, args.suite.resolve().parent, args)
            else:
                row = dict(task=task["name"], agent=agent["name"], dry_run=True)
            print(json.dumps(row), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
