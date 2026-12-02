# AGENTS.md

Follow the [repository instructions](../../AGENTS.md) when working on the phone app.

## What this is

An Expo (SDK 58, React Native, expo-router, strict TypeScript) client that
remote-controls a Mac running RustCode over the RustCode **remote gateway**: the
wire protocol v1, JSON text frames over one WebSocket to the host.

Nothing here runs an agent. The app pairs with one Mac at a time, lists the
threads that host shares, attaches to one, reads its transcript, and sends
prompts, approvals and answers; every turn runs on the Mac, in that thread's
workspace.

## Commands

```sh
bun install
bun run typecheck     # tsc --noEmit, strict
bun run test          # vitest, the pure TypeScript layers
bun run lint          # expo lint
bun run ios           # or android, web, start
timeout 180 bunx expo-doctor
```

Tests need no simulator, no Metro and no host: the socket is behind
`src/remote/transport.ts` and the tests drive a fake one. Do not start dev
servers, simulators or watchers to verify a change; `typecheck` and `test` are
the gate. A simulator or a phone build is for when the user asks to see or
install the app (see "Install on the iPhone").

## Install on the iPhone

Only when the user says yes. A Release build bundles the JavaScript, so the
app runs without Metro. Find the phone's UDID, build and install (5–10
minutes; run it in the background):

```sh
xcrun devicectl list devices
cd ios
xcodebuild -workspace RustCode.xcworkspace -scheme RustCode -configuration Release \
  -destination id=<UDID> -derivedDataPath build/dd \
  -allowProvisioningUpdates DEVELOPMENT_TEAM=BASX87TVQU build
xcrun devicectl device install app --device <UDID> build/dd/Build/Products/Release-iphoneos/RustCode.app
```

What has failed, and the fix:

- `No Accounts` or `No profiles for 'com.lhagfoss.rustcode.mobile'`: Xcode has
  no Apple ID signed in. Only the user can fix it: Xcode › Settings › Accounts,
  the account for team `BASX87TVQU`.
- Hermes script, `node: No such file or directory`: the git-ignored
  `ios/.xcode.env.local` names an old Homebrew Node. Point it at the stable
  link: `export NODE_BINARY=/opt/homebrew/opt/node@22/bin/node`.
- `with-environment.sh: No such file or directory`: `node_modules` is missing;
  run `bun install --frozen-lockfile`.
- `Build input file cannot be found … ReactCodegen`: the generated native code
  is missing; run `pod install` in `ios/`.
- The first launch says the developer is untrusted: on the phone, Settings ›
  General › VPN & Device Management.

The install keeps the app's data, so the pairing survives. A development
profile expires (7 days on a free Apple ID, a year on a paid team); after that
the app stops opening until it is installed again.

To look at a screen without a phone, build the same way for a simulator
(`bunx expo run:ios --device <simulator UDID> --configuration Release --no-bundler`)
with `EXPO_PUBLIC_RUSTCODE_ADDRESS` set to an address nothing answers, so it
shows the offline states. Never pair a simulator with the user's real Mac
without asking.

## Ground rules

- Conventional Commits (`feat(mobile): …`, `fix(mobile): …`, imperative, no
  period). One task per branch and PR.
- No AI or agent attribution anywhere: no co-author trailers, no session links,
  no "generated with" footers in commits, PRs, comments or notes.
- Keep the scope small and preserve unrelated work. Never force-push or rebase
  in a shared checkout.
- Tolerate what the host does not know: an unknown enum value, event type or
  error code is decoded into an `unknown` case, never an exception. An unknown
  event of an attached thread still advances `sequence`.
- A token is a secret. It goes to `expo-secure-store` (the Keychain on iOS) and
  nowhere else: never AsyncStorage, never a log, never a screen. The Expo
  implementations live in `src/hosts/expo-storage.ts` and
  `src/pairing/device.ts` (and the Bonjour browser in
  `src/discovery/browser.ts`); the rest of `src/` stays pure TypeScript so the
  vitest suite needs no simulator, React Native or Expo module.
- Pairing input is validated before anything is dialled: the QR payload is the
  contract's schema and another `protocol_version` is refused, not guessed at.

## Where the contract lives

Read-only references in the RustCode repository:

- `docs/remote-protocol/README.md` — the whole wire contract.
- `docs/remote-protocol/v1/*.schema.json` and `v1/golden/` — schemas and golden
  frames, generated from `rustcode/engine/src/remote/protocol.rs`.
- `docs/remote.md` — running the gateway, sharing a thread, pairing, network.
- `ios/RustCodeRemote/Sources/RustCodeRemote/` — the reference Swift client:
  handshake, request correlation, receipts, reconnect. Match its semantics.

`test/fixtures/golden/` is a copy of the golden frames, with the source revision
in its README. Refresh it after an intended protocol change and keep every frame
decoding.

## Invariants

- **A mutation is never sent twice.** If the response is lost (socket closed,
  timeout, `receipt: "unknown"`), keep its `request_id` and ask the host with
  `get_request_status` after reconnecting. Only the user may send a new request,
  under a new id, after seeing the outcome. `src/remote/client.ts` keeps the
  book, `src/connection/manager.ts` resolves it, `test/reconnect.test.ts` holds
  it down. Do not "just retry" a prompt, an approval or a cancel.
- **`NATIVE_ORIGIN` lives in one place** (`src/remote/origin.ts`), because the
  gateway accepts exactly `rustcode-mobile://app` as the socket's `Origin` and
  refuses a socket without one.
- **Sequence rules.** Every event of an attached thread is the previous sequence
  plus one, except `snapshot`, `resync_required` and `thread_closed`, which
  carry a watermark. A gap that the rules do not explain is not patched over:
  attach again without a cursor. Nothing between `resync_required` and its
  `snapshot` is applied.
- **Thread names on the wire.** The client asks for `wire_names: "thread"` in
  its handshake, and speaks thread names only when the gateway echoes the field
  in its `paired` or `authenticated` answer; an older gateway leaves it out and
  the connection keeps the v1 session names (`WireNameMode`, passed from
  `RemoteClient.usesThreadNames` into the encoders). Decoders accept both
  spellings because the golden frames and older gateways use the v1 session
  names.

## Layout

- `src/remote/` — protocol types, wire codecs, transport, one-connection client,
  reducers. Pure TypeScript; no React, no Expo.
- `src/connection/` — the connection manager (phases, backoff, resume, receipt
  lookup, the actions on one thread), the zustand store, the app singleton,
  the launch auto-connect and hooks, and the dev host config. `store.ts`
  carries the host capabilities from the thread list.
- `src/pairing/` — QR and manual-entry validation (`parse.ts`, `address.ts`),
  the per-install id, the device name, and the pairing orchestration
  (`pair.ts`). The handshake itself is `ConnectionManager.pair()`, one
  short-lived socket that is not the app's connection.
- `src/discovery/` — finding Macs on the network: `records.ts` parses a
  resolved `_rustcode._tcp` record (TXT `protocol`, `gateway`, `caps`) and
  orders its addresses, `browser.ts` wraps the native Bonjour module and
  answers nothing where it is missing (Expo Go, the web).
- `src/remote/noise.ts`, `src/remote/sealed.ts` — sealed connections:
  `Noise_NK_25519_ChaChaPoly_SHA256` to the gateway's `sealed_key` from the
  QR code (stored with the host), wrapped around the transport so the layers
  above send and receive plain JSON. A host without a key stays plain.
  `test/noise.test.ts` holds the cacophony vector the Rust gateway checks.
  The CSPRNG is `expo-crypto`, installed by `src/remote/expo-random.ts`.
- `src/remote/dial.ts` — a gateway with several addresses (QR `alternates`, a
  saved host's fallbacks): each is tried in order with a short open timeout,
  and only a socket that never opened falls through to the next one.
- `src/hosts/` — the saved-host store. The index of non-secret metadata is in
  AsyncStorage, each token under its own key in `expo-secure-store`; both sit
  behind `KeyValueStorage` so the tests use `MemoryStorage`. Auto-connect uses
  the last used host; forgetting removes the token too.
- `src/ui/` — the shared primitives the screens build on: `Screen` (the native
  navigation bar, Liquid Glass on iOS 26; `sheet` for a sheet's own header),
  `GlassSurface`, `Tap` (every pressable: spring scale, pressed fill, haptic),
  `haptic()`, `Button`, `TextField`, `Card`/`Row`, `Badge`, `ProjectMark`. Do
  not use a bare `Pressable` or a React Native `Modal`.
- `src/theme/` — the desktop app's design tokens as a typed theme and
  `useTheme()`. Colours come from `apps/desktop/src/index.css` (`--rc-*`); do
  not invent new ones.
- `src/app/` — expo-router screens: `index` (the thread list grouped by
  collapsible project, or a redirect to pairing when nothing is paired), `pair`
  (manual address and code, QR scanning through `expo-camera`), `thread/[id]`.
  Every sheet is a native `formSheet` route with detents, declared in
  `_layout.tsx`: `new-thread`, `settings`, `hosts`, `stats`, `thread-actions`,
  `changes/[id]`. Leave a sheet with `router.back()`, and call
  `router.dismissAll()` before pushing a card screen from one.
- `test/` — vitest, fixtures, and the fake transport.

## Design

Match the RustCode desktop app: `docs/design.md` and
`apps/desktop/src/index.css` in the RustCode repository. Everything visual comes
from `src/theme/tokens.ts`, light and dark, following the system setting.
