# Compare computer controls

Use a disposable test account on a development machine with no personal
browser profiles or sync. From the repository root run

    python3 -m http.server 8765 --bind 127.0.0.1 --directory scripts/control-trial

Open http://127.0.0.1:8765/ on that machine. Stop the server with Ctrl+C.
To check the fixture alone with desktop dependencies present, run
`CHROMIUM=/usr/bin/chromium node apps/desktop/scripts/control-trial.mjs`
(adjust the executable path). Playwright simulates both people in this
check. It measures neither a driver nor a real handoff.

## Candidates

- RustCode browser tools use per-thread headless Chrome. Check the main
  task in Preview. Use **Take control** before confirming, then **Resume
  agent**. A single target has one set of element refs and request rules.
  Mark unsupported tab switching and recording as unavailable.
- For an optional [Browse](https://github.com/anomalyco/browse) trial,
  use an already paired test extension and matching local binary.
  In the disposable RustCode account only, with no existing browse-trial
  entry, register the stdio server with
  `rc mcp add browse-trial -- browse mcp --tools plain`. Check
  `rc mcp list`, start a fresh thread with external MCP support and
  select only that server for browser actions. Use Browse's own handoff.
  RustCode's built-in browser site grants, pause and stop do **not**
  govern an external server. Afterward end the thread, run
  `rc mcp remove browse-trial`, disconnect the extension and close the
  test profile. Removing a config entry does not stop a running relay.
- Compare RustCode desktop control with standalone
  [Cua Driver](https://cua.ai/docs/cua-driver/quickstart) on the same
  visible Chromium window, OS, display scale and permission settings.
  Use only one driver at a time. Leave a blank editor in front and note
  whether it loses focus during background actions. Never type into it.
  Stop on wrong-window input. Test desktop handoff by suspending inputs
  until the operator explicitly resumes.

## Trial

1. Start a fresh page. Read the Project field and retain its reference.
   Press **Refresh field**, wait for **Field replaced**, then fill the
   new field with Cedar. Count repeat reads and stale reference failures.
2. Yield to the operator. They press **Confirm by hand** and explicitly
   return control. Finish only after **Confirmed** appears. Record the
   displayed duration, including operator time. The fixture checks order,
   not who clicked. Verify the pause separately from the action trace.
3. In a separate run, open **Open reference**, read the project name,
   close that tab and repeat the task using the name. Verify the original
   tab survived. If supported, record only the field refresh, stop before
   handoff, check playback and delete the recording.

Repeat five times per candidate with the same operator and fresh state.
Use manual calls unless model usage has been approved. Report successes
out of five, median successful duration, operator time, calls, retries,
unexpected focus changes and wrong-window actions separately per task.
The page's blur count includes intentional tab changes and cannot detect
another app losing focus. Verify focus from the desktop.

Keep the native defaults unless a candidate improves completion or
recovery without more focus disruption or wrong-window input. Before
integrating any replacement, verify equivalent approval, revocation and
stop behavior. Before adding native tabs, apply page rules and invalidate
refs on every switch. Recording needs visible opt-in and a stop on handoff.
