# RustCode terminal

Run `rustcode` for the inline terminal UI or `rustcode --fullscreen` for an alternate screen.
The binary owns its agent loop, tools, provider connections and sessions.
From the repository root, build it with `cargo build --locked -p rustcode-harness`.
A copy of this directory can also build from its own `Cargo.toml`.

## Connect a model

For a ChatGPT subscription, run `rustcode auth login` or type `/login openai` inside the TUI.
On SSH, use `rustcode auth login --headless` and follow the port forwarding instructions.
Login imports the account's model catalog. Use `/model` to choose a profile,
`/account` to inspect it and `/help` for other commands.

```sh
rustcode auth status
rustcode auth login --new
rustcode auth login ACCOUNT_ID
rustcode auth refresh ACCOUNT_ID
rustcode auth logout ACCOUNT_ID
```

Status shows account IDs and marks the default profile with a star.
Use `login ACCOUNT_ID` to reconnect an expired account. Logout revokes the
saved connection. Use `logout --all` to sign out all terminal ChatGPT accounts.

For an OpenAI-compatible server, configure the key in your environment
and pass its variable name. Omit `--env-key` for a keyless local server.

```sh
rustcode auth add work --url https://api.example.com/v1 --model MODEL_ID --env-key WORK_API_KEY
rustcode auth add local --url http://127.0.0.1:8080/v1 --model MODEL_ID
rustcode auth use work
rustcode auth remove local
```

Adding a profile selects it. Use a full URL ending in `/responses` for Responses,
or `/v1` for Chat Completions. HTTP is accepted only on loopback.
Removal leaves credentials alone and protects the active, small and vision profiles.

## Sessions and isolation

- `rustcode -m PROFILE -p "…"` selects a profile for this run. Unknown names stop before inference.
- `rustcode --resume` reopens a terminal session. `rustcode sessions list` shows available IDs.
- The terminal uses `~/.config/rustcode-cli` on Unix (respects `XDG_CONFIG_HOME`),
  `%APPDATA%/rustcode-cli` on Windows, or `RUSTCODE_CLI_CONFIG_DIR` when set.
  Project overrides live in `.rustcode-cli/config.toml`. Auth commands edit global terminal settings.
- The terminal has a separate OS credential service, `org.rustcode.cli.provider-auth`.
  Existing ADE accounts and threads stay where they are. Sign in separately.
  Changing the config path alone does not change the OS credential service.
- Use trusted workspaces. Commands run with the user's permissions by default.
  MCP servers, Discord presence and delegation start off. Use `/delegate` for one
  task, `/delegate on` for the session, and `/delegate off` to disable it.

## ACP

An editor or benchmark client can start `rustcode --acp` over stdio.
Each `session/new` gets its own ID. Select a profile by name with
`session/set_config_option` and `configId = "model"`. Completed turns include
provider token usage when available. Estimated totals are omitted.

The ADE keeps its own built-in loop and external harness selection. To opt in
to this separate agent there, register a custom ACP harness with a distinct ID,
for example `terminal-local`, and the command `rustcode --acp`.
The ADE's `rc --acp` serves its own clients and extensions.

See [ACP comparisons](../../docs/benchmarks/acp.md) for Pi runs.
The terminal is based on the terminal-first revision `30d9b38f9`.
Its UI, commands and sessions can differ from later ADE-backed versions.
