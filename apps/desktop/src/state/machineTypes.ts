/**
 * Where a machine stands, as the shell reports it. `unavailable` is a machine a route reached
 * that would not serve this computer (its server is not running, another protocol version, this
 * device not allowed): `reason` says which, and the shell keeps trying.
 */
export type MachineState =
  | "connecting"
  | "connected"
  | "offline"
  | "unavailable"
  | "needsPairing"
  | "stopped";

/**
 * Why a machine is not connected, as the shell names it: `unreachable` (no route answered),
 * `rejected_token`, `version_mismatch`, `not_allowed`, `server_not_running`, `busy`, `rejected`,
 * or `dropped` (it was up and the connection ended).
 */
export type MachineReason =
  | "unreachable"
  | "rejected_token"
  | "version_mismatch"
  | "not_allowed"
  | "server_not_running"
  | "busy"
  | "rejected"
  | "dropped";

/** One way to reach a machine: a LAN address, Tailscale, a VPN, SSH, or public. */
export interface MachineRoute {
  /** `lan`, `netbird`, `tailscale`, `zerotier`, `vpn`, `ssh` or `public`. */
  kind: string;
  address: string;
  /** The mesh product the address is on (`netbird`, `tailscale`, `zerotier`), when the machine named it. */
  provider?: string | null;
  /** The network encrypts the traffic (Tailscale, a VPN); a LAN route does not. */
  encrypted: boolean;
  /** What the last test of this route found, or null if it was never tested. */
  probe?: RouteProbe | null;
  /** Turned off in its settings: shown, never dialled. */
  off?: boolean;
  /** Added by hand, so removing it is final; one the machine reports comes back. */
  manual?: boolean;
  /** An SSH route's `user@host` or alias, and RustCode's port there. */
  sshDestination?: string | null;
  sshGatewayPort?: number | null;
}

/** The last plain connect to one route: whether it answered and how fast. */
export interface RouteProbe {
  outcome: "reachable" | "refused" | "timeout" | "unreachable";
  /** Milliseconds to connect, or to be turned away; null for a timeout. */
  latencyMs: number | null;
  detail: string | null;
  at: string;
}

/** A machine that moved to another kind of network while this app held it. */
export interface MachineRouteChange {
  seq: number;
  from: MachineRoute;
  to: MachineRoute;
  /** From a tunnel to a network that does not encrypt. */
  downgrade: boolean;
}

/** A saved machine, as `machines_list` reports it. */
export interface Machine {
  id: string;
  /** The name the machine reports. */
  name: string;
  /** The name this app shows, or null while the reported one is shown. */
  displayName?: string | null;
  /** The glyph this app draws, or null for the platform's own. */
  icon?: string | null;
  /** The series tint of that glyph, `1`..`8`. */
  iconTint?: string | null;
  /** `macos`, `windows`, `linux`, or `unknown`. */
  platform: string;
  /** The RustCode version it reported when it last answered, or null. */
  version: string | null;
  /** New threads are not started here from this app; its connection stays. */
  paused?: boolean;
  routes: MachineRoute[];
  /** The route in use, or the one it will try first. */
  route: MachineRoute | null;
  /**
   * The latest time this app reached the machine over another kind of network than before (the
   * LAN where it was a tunnel). `seq` counts them, so each is told once.
   */
  routeChange?: MachineRouteChange | null;
  state: MachineState;
  /** Why it is not connected, or null while it is (or has not tried yet). */
  reason?: MachineReason | null;
  detail: string | null;
  /**
   * What to check when the machine is reachable one way and not another, e.g.
   * the LAN works while the NetBird address does not. Set by the shell; the
   * page may show it next to `detail`.
   */
  hint: string | null;
  /** Seconds until the next attempt, while it waits. */
  retryInSecs: number | null;
  /**
   * A forwarded port whose tunnel, run outside RustCode (`ssh -L`), is why the machine is away:
   * the row offers to let RustCode manage that tunnel. Null when there is nothing to offer.
   */
  forward?: MachineForward | null;
  addedAt: string;
  lastConnectedAt: string | null;
}

/** The forwarded-port route of a machine whose tunnel is down (`ForwardView` in the shell). */
export interface MachineForward {
  /** The forwarded route, e.g. `127.0.0.1:17880`. */
  address: string;
  /** The host that `ssh -L` signs in to, when the shell found it running; null asks for it. */
  ssh: string | null;
  sshPort: number | null;
  identity: string | null;
  /** The gateway's port on that host, where the forward pointed. */
  gatewayPort: number;
}

/**
 * A machine the Add sheet can list without an address typed, as
 * `machines_discover` reports it: one Bonjour found on this network, or one
 * whose own handshake reported an overlay address (NetBird, Tailscale) that
 * this app saved for it.
 */
export interface DiscoveredMachine {
  name: string;
  /** `bonjour` for a machine announcing itself here, `overlay` for a saved one reached over a tunnel. */
  source?: "bonjour" | "overlay";
  address: string | null;
  addresses: string[];
  gatewayId: string | null;
  /** The machine's platform, when it is saved and has said. */
  platform?: string | null;
  /** The RustCode version it runs, when it is saved and has answered. */
  version?: string | null;
  /** `lan`, `netbird`, `tailscale`, `zerotier`, `vpn` or `public`. */
  routeKind?: string;
  /** What to check when one kind of route does not answer (PR 3402). */
  hint?: string | null;
  /** This app already has it saved. */
  saved: boolean;
}

/**
 * What `machines_discover` answers: the rows, and what to say when the local
 * search failed — the overlay rows come from this app's registry and are in
 * `rows` either way.
 */
export interface Discovery {
  rows: DiscoveredMachine[];
  notice: string | null;
}

/** This computer's remote gateway, as `server status` reports it (`docs/remote.md`). */
export interface GatewayService {
  /** Remote access is on for this computer. */
  remoteEnabled: boolean;
  /** A gateway answers now, so paired devices can reach this computer. */
  running: boolean;
  /** What devices dial, while it runs. */
  address: string | null;
  advertised: string | null;
  /** Who started it: the server (it outlives the app), the app, or a terminal. */
  owner: "server" | "app" | "terminal" | null;
  version: string | null;
  pid: number | null;
  pairedDevices: number;
  /** The port it starts on from its recorded settings, while it runs not. */
  port: number | null;
}

/** The `rustcode` a shell finds first on `PATH`; an older copy is issue 3411. */
export interface PathRustcode {
  path: string;
  version: string | null;
}

/** The RustCode server as this computer runs it in the background (`server status`). */
export interface ServerService {
  /** A service is in place, so the server starts when you log in. */
  installed: boolean;
  /** A server answers on its socket now. */
  running: boolean;
  /** The running server's version. */
  version: string | null;
  /** The version of the `rustcode` that answered. */
  cliVersion: string | null;
  /** The remote gateway: whether this computer stays reachable with the app closed. */
  gateway: GatewayService;
  /** The `rustcode` on `PATH`, when it is another engine than this app's. */
  pathRustcode: PathRustcode | null;
  /** `linger-disabled`, `version-mismatch`, `path-version-mismatch` and the rest, as `server status` words them. */
  problems: { code: string; message: string }[];
  /** Why the status could not be read, when it could not. */
  error: string | null;
}

/** An accepted connection request, waiting for the code the machine shows. */
export interface AskView {
  askId: string;
  codeLength: number;
  expiresInSecs: number;
}

/**
 * Where the Add machine flow stands. `askId` is this page's own name for the
 * request, made before anything is dialled, so Cancel can drop it at any
 * point — even while the other machine's owner is still deciding. `since` is
 * when the stage began, so the page can say when nothing is coming back.
 */
export type Pairing =
  | { stage: "waiting"; address: string; host: string; askId: string; since: number }
  | {
      stage: "code";
      address: string;
      host: string;
      askId: string;
      codeLength: number;
      expiresAt: number;
    }
  | { stage: "pairing"; address: string; host: string; askId: string; since: number };
