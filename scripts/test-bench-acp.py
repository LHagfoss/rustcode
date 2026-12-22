"""Offline smoke test for the benchmark protocol and per-run workspace isolation."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def fake_agent():
    for line in sys.stdin:
        request = json.loads(line)
        method = request.get("method")
        answer = {}
        if method == "session/new":
            assert not Path("edited").exists()
            answer = {"sessionId": "test"}
        elif method == "session/prompt":
            print(json.dumps({"id": 8, "method": "session/request_permission", "params": {
                "options": [{"kind": "allow_once", "optionId": "yes"}]}}), flush=True)
            continue
        elif method is None:
            if request["result"]["outcome"]["outcome"] == "selected":
                Path("edited").touch()
            request["id"] = 4
            answer = {"stopReason": "end_turn", "usage": {"totalTokens": 33}}
        print(json.dumps({"id": request["id"], "result": answer}), flush=True)


def test_runner():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "fixture").mkdir()
        suite = root / "suite.json"
        suite.write_text(json.dumps({
            "tasks": [{"name": "touch", "fixture": "fixture", "prompt": "touch edited",
                       "check": [sys.executable, "-c", "from pathlib import Path;exit(int(not Path('edited').exists()))"]}],
            "agents": [{"name": name, "command": [sys.executable, str(Path(__file__).resolve()), "--fake"]}
                       for name in ["first", "second"]]}))

        def rows(*flags):
            output = subprocess.check_output(
                [sys.executable, Path(__file__).with_name("bench-acp.py"), suite, *flags],
                text=True, timeout=15)
            return [json.loads(line) for line in output.splitlines()]

        assert all(r["dry_run"] for r in rows())
        assert all(r["denied"] == 1 and not r["passed"] for r in rows("--run"))
        results = rows("--run", "--allow-once")
        assert len(results) == 2 and all(r["passed"] and r["usage"]["totalTokens"] == 33 for r in results)
        assert not (root / "fixture" / "edited").exists()


if __name__ == "__main__":
    fake_agent() if "--fake" in sys.argv else test_runner()
