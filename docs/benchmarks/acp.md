# Compare ACP harnesses

Use the same model, task, starting files, permission policy and acceptance
command for both agents. Keep the suite outside its fixtures. For example,
put a small project and its tests in `addition/` next to `suite.json`.

```json
{
  "agents": [
    {"name":"rustcode","command":["rustcode","acp"],"model":"replace-with-terminal-profile-name"},
    {"name":"pi","command":["pi-acp"],"model":"replace-with-pi-model-id"}
  ],
  "tasks": [
    {"name":"addition","fixture":"addition","prompt":"Fix addition for negative numbers.","check":["python3","-m","unittest"]}
  ]
}
```

Use the command for your installed Pi adapter. The runner does not install
software. Each task and agent gets a fresh process, session and copy of the
fixture. Use absolute paths for local executables. The client sets the
requested model via ACP and reports a setup failure if the request fails.
Omitting `model` uses that agent's own default.

```sh
python3 scripts/bench-acp.py suite.json
python3 scripts/bench-acp.py suite.json --run --timeout 300 > runs.jsonl
```

The first command lists cases without starting agents. The second runs
real, potentially billable turns. Permission requests are declined unless
`--allow-once` is set, which approves every request offering that option.
Use trusted commands in an isolated environment. A copied fixture is not a
sandbox. Agents and checks inherit your environment, can access the host and
can follow symlinks. Keep credentials and unrelated files out of reach.

Each JSON line records the check exit code, stop reason, time to first text,
startup and turn durations, calls, refusals and usage where reported.
A pass requires `end_turn` and a successful check. Compare pass rates before
timing, report setup errors separately and leave missing token counts unknown.
Do not compare token costs without accounting for each provider's cache and
billing rules. Checks inside a fixture can be edited by agents, so use an
external grader for scored runs. The runner discards working copies.

Run `python3 scripts/test-bench-acp.py` for the offline protocol smoke test.

## Starter suite

Run `python3 scripts/bench-acp.py evals/terminal/suite.json` for a dry run.
The two fixtures exercise account selection and separation of terminal settings
from ADE settings. Before a real run, copy the suite next to the original and
set each agent's `model` to the corresponding ID. The terminal uses the
profile name printed by `rustcode auth status`. Pi uses the model ID exposed
by its ACP adapter. The sample leaves both on their configured defaults.
