/**
 * The connection manager: one per host, the only thing that talks to a gateway.
 *
 * Its shape is the upstream mobile client's connection supervisor, minus Effect: an explicit state
 * machine (`idle → connecting → authenticating → ready`, with `reconnecting`
 * and `failed`), exponential backoff with jitter, and a store the UI reads.
 * Its request semantics are the iOS app's `LiveRemoteClient`: correlated
 * requests, and a mutation whose outcome was lost is never sent again — after
 * reconnecting the host is asked with `get_request_status` instead.
 *
 * After every successful handshake it re-subscribes the thread list and
 * re-attaches the thread on screen with the cursor it holds, so the gateway can
 * replay what was missed or answer with a fresh snapshot.
 */
import {
  type UncertainMutation,
} from '@/remote/client';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  RemoteClient,
  RemoteClientError,
  SEALED_REFUSED,
  THREAD_START_TIMEOUT_MS,
} from '@/remote/client';
import { parseSealedKey } from '@/remote/noise';
import { candidateAddresses } from '@/pairing/address';
import {
  addressesOf,
  dialOrder,
  mergeRelays,
  mergeRoutes,
  promoteRoute,
  relayRoutesOf,
  routesFrom,
} from '@/hosts/routes';
import { type DeviceKey, authSignedMessage } from '@/remote/device-key';
import {
  RELAY_SOCKET_FAILED,
  type RelayFetch,
  isRelayAddress,
  prepareRelayDial,
} from '@/remote/relay';
import {
  FALLBACK_OPEN_TIMEOUT_MS,
  UnreachableAddressesError,
  dialFirst,
  isUnreachable,
  openTimeoutFor,
} from '@/remote/dial';
import { gatewayUrl } from '@/remote/origin';
import {
  type ApprovalChoice,
  type HostSettings,
  type PairedResult,
  type PairingMethod,
  type QuestionAnswer,
  type RemoteFrame,
  type RemoteResponse,
  type RequestId,
  type HostRoute,
  type RemoteOperation,
  type SavedThread,
  type SettingsResult,
  type ThreadCloseReason,
  type ThreadId,
  type UsageResult,
} from '@/remote/protocol';
import type { TransportFactory } from '@/remote/transport';
import {
  EMPTY_THREAD_LIST,
  attachedFromSnapshot,
  applyEventFrame,
  applyThreads,
  withHistory,
  withTail,
} from '@/remote/reducer';
import {
  type ConnectionState,
  type ConnectionStore,
  createConnectionStore,
  withMark,
} from './store';

/** Where a paired host lives and the device token it issued. */
export interface HostCredentials {
  /** `host:port` as the QR code gave it, or a bare host. */
  address: string;
  /**
   * More addresses of the same gateway, tried in order when `address` does
   * not open. The one that answers is tried first on the next reconnect.
   */
  alternates?: string[];
  /**
   * Every route of this host, best first; `address` is the first entry. A
   * route carries the kind of network it is on, for the host details screen.
   */
  routes?: HostRoute[];
  deviceId: string;
  token: string;
  gatewayId?: string;
  hostName?: string;
  /**
   * The gateway's `sealed_key` (unpadded base64url X25519 public key): every
   * connection to it is sealed end to end. Absent for an older gateway.
   */
  sealedKey?: string;
  /**
   * Relays the host is registered with, `rustcode-relay://host:port`: dialled
   * after every direct route, and only with a `sealedKey` and `keyAuth`.
   */
  relays?: string[];
  /**
   * The host took this install's device key: sign in with `describe` and a
   * signature, never the token (which may be empty).
   */
  keyAuth?: boolean;
}

export interface ReconnectPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface ConnectionManagerOptions {
  store?: ConnectionStore;
  transport?: TransportFactory;
  requestTimeoutMs?: number;
  /** `create_thread` starts a session owner on the host, which can take a minute. */
  threadStartTimeoutMs?: number;
  reconnect?: Partial<ReconnectPolicy>;
  /** Injectable for tests: a number in [0, 1). */
  random?: () => number;
  now?: () => number;
  newRequestId?: (prefix: string) => string;
  /**
   * This install's device key (`pairing/device-key.ts`). Without one the
   * manager pairs and signs in with tokens only, and never dials a relay.
   */
  deviceKey?: () => Promise<DeviceKey>;
  /** `fetch`, for a relay's dial challenge; the global one when absent. */
  fetch?: RelayFetch;
}

const DEFAULT_RECONNECT: ReconnectPolicy = { baseDelayMs: 500, maxDelayMs: 30_000 };

/**
 * Automatic attempts in one streak before the manager stops and waits for the
 * user, the same number the iOS app uses (`ReconnectPolicy.swift`).
 */
export const MAX_RECONNECT_ATTEMPTS = 8;

/** How often earlier routes are probed again while connected. */
export const ROUTE_PROBE_INTERVAL_MS = 60_000;

/** Pages of `list_saved_threads` one refresh reads, so a huge store is bounded. */
const MAX_SAVED_PAGES = 20;

/**
 * The code for a host this device signs in to by key whose `described` frame
 * carries no challenge: it no longer takes keys, and the token is gone.
 */
export const KEY_UNSUPPORTED = 'key_unsupported';

/** Error codes after which reconnecting cannot help; the user must pair again. */
const TERMINAL_CODES = new Set([
  'unauthorized',
  'revoked',
  'pairing_failed',
  'unsupported_version',
  SEALED_REFUSED,
  KEY_UNSUPPORTED,
]);

/**
 * Why an action the app asked for could not even be sent. A request the host
 * answered badly is a `RemoteClientError` with a protocol `code` instead; this
 * is the local half: no connection, or a thread whose turn or question the
 * app does not hold.
 */
export type ConnectionActionErrorKind =
  | 'not_connected'
  | 'unknown_thread'
  | 'no_turn'
  | 'no_question'
  /** The host does not advertise the capability the action needs. */
  | 'unsupported';

export class ConnectionActionError extends Error {
  readonly kind: ConnectionActionErrorKind;
  readonly threadId?: ThreadId;

  constructor(kind: ConnectionActionErrorKind, message: string, threadId?: ThreadId) {
    super(message);
    this.name = 'ConnectionActionError';
    this.kind = kind;
    this.threadId = threadId;
  }
}

/** What `createThread` answers once the host has registered the thread. */
export interface CreatedThread {
  /** The new thread's id; the screen opens it whatever happened to the prompt. */
  threadId: ThreadId;
  /** The host's `thread_created` answer, unchanged. */
  response: RemoteResponse;
  /**
   * Why the first prompt did not reach the host. The thread exists either way,
   * so this is reported to the thread's screen instead of thrown: a lost prompt
   * must not hide a thread the user asked for.
   */
  promptError?: unknown;
}

/** A detach the app asked for; it waits one turn for a re-entry to call it off. */
interface PendingDetach {
  threadId: ThreadId;
  registrationEpoch: number;
  client: RemoteClient;
  /** Resolves the `detachThread()` promise, whether sent, called off or failed. */
  settle: () => void;
}

/** What the pairing screen hands to `pair()`: the address and one secret. */
export interface PairingAttempt {
  /** `host:port`, or a bare host on the gateway's default port. */
  address: string;
  /** More addresses of the same gateway, tried in order when `address` does not open. */
  alternates?: string[];
  method: PairingMethod;
  /** The QR code's credential, or the eight-digit manual code. */
  secret: string;
  deviceName: string;
  /** Generated once per install; pairing again replaces that device record. */
  installId?: string;
  timeoutMs?: number;
  /** The QR code's `sealed_key`: the pairing socket is sealed to it. */
  sealedKey?: string;
}

export class ConnectionManager {
  readonly store: ConnectionStore;

  private readonly transport?: TransportFactory;
  private readonly requestTimeoutMs: number;
  private readonly threadStartTimeoutMs: number;
  private readonly reconnect: ReconnectPolicy;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly newRequestId?: (prefix: string) => string;
  private readonly deviceKey?: () => Promise<DeviceKey>;
  private readonly fetch?: RelayFetch;

  private config?: HostCredentials;
  private client?: RemoteClient;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** Re-probes earlier routes while connected, to move back when one works. */
  private probeTimer?: ReturnType<typeof setTimeout>;
  /** True until `stop()`; a reconnect scheduled before it must not fire. */
  private stopped = true;
  /** The threads whose attach is in flight, so a push does not attach twice. */
  private readonly attachingThreads = new Set<ThreadId>();
  /**
   * Set by `detachThread()`: the user dropped the thread, so a reconnect must
   * not attach it again behind their back. `selectThread()` clears it.
   */
  private detached = false;
  /** A detach still waiting to be sent, which a re-entry can call off. */
  private pendingDetach?: PendingDetach;
  /**
   * One thread's attach and detach requests, in the order the user asked for
   * them, so a detach cannot land after the attach that replaced it.
   */
  private readonly threadQueue = new Map<ThreadId, Promise<void>>();
  /** Mutations carried across connections until their outcome is resolved. */
  private uncertain = new Map<RequestId, UncertainMutation>();

  constructor(options: ConnectionManagerOptions = {}) {
    this.store = options.store ?? createConnectionStore();
    this.transport = options.transport;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.threadStartTimeoutMs = options.threadStartTimeoutMs ?? THREAD_START_TIMEOUT_MS;
    this.reconnect = { ...DEFAULT_RECONNECT, ...options.reconnect };
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
    this.newRequestId = options.newRequestId;
    this.deviceKey = options.deviceKey;
    this.fetch = options.fetch;
  }

  get state(): ConnectionState {
    return this.store.getState();
  }

  /** Starts (or restarts) the connection to a host. Idempotent per host. */
  start(config: HostCredentials): void {
    const current = this.config;
    if (
      !this.stopped &&
      current &&
      current.address === config.address &&
      sameAddresses(current, config) &&
      current.token === config.token
    ) {
      return;
    }
    this.stopTimers();
    this.cancelPendingDetach();
    const previous = this.client;
    this.client = undefined;
    previous?.close();
    const changedHost = current !== undefined && this.isAnotherHost(current, config);
    if (changedHost) {
      // Another host cannot answer for these: the lost mutations are dropped
      // rather than asked about at an address they never reached.
      this.uncertain.clear();
    }
    this.config = config;
    this.stopped = false;
    this.detached = false;
    this.attachUncertain(previous);
    this.store.setState({
      attempt: 0,
      failure: undefined,
      retryAt: undefined,
      attachError: undefined,
      ...(changedHost
        ? {
            selectedThreadId: undefined,
            droppedThreadId: undefined,
            attached: undefined,
            capabilities: [],
            threads: EMPTY_THREAD_LIST,
            savedThreads: { threads: [], loaded: false, loading: false },
            routes: undefined,
            relays: undefined,
            keyAuth: undefined,
            threadMarks: {},
            // Another host knows nothing of the previous one's identity.
            gatewayId: undefined,
            instanceId: undefined,
            hostName: undefined,
          }
        : {}),
    });
    void this.beginAttempt();
  }

  /** Stops reconnecting and closes the socket. The store keeps its last data. */
  stop(): void {
    this.stopped = true;
    this.stopTimers();
    // The socket is going away: a detach still waiting for its turn is moot.
    this.cancelPendingDetach();
    const client = this.client;
    this.client = undefined;
    this.attachUncertain(client);
    client?.close();
    this.store.setState({ phase: 'idle', retryAt: undefined });
  }

  /** Tries again now, after `failed` or while a reconnect is pending. */
  retry(): void {
    if (!this.config) return;
    this.stopTimers();
    this.stopped = false;
    this.store.setState({ attempt: 0, failure: undefined, retryAt: undefined });
    void this.beginAttempt();
  }

  /** @deprecated The older name of `retry()`. */
  retryNow(): void {
    this.retry();
  }

  /** Opens a thread: attached now when ready, otherwise on the next connect. */
  async selectThread(threadId: ThreadId): Promise<void> {
    // A detach that has not gone out yet is about to be superseded by this
    // attach, which replaces the subscription on the host anyway.
    this.cancelPendingDetach(threadId);
    const client = this.client;
    const holding = this.state.attached;
    // The selection changes with the tap, not when this call gets its turn: an
    // attach still in flight for the previous thread must not land afterwards.
    this.store.setState({
      selectedThreadId: threadId,
      droppedThreadId: undefined,
      attachError: undefined,
    });
    if (holding && holding.threadId !== threadId) {
      // Frees the previous subscription; the new selection is made above, so
      // this is not the user detaching the thread they want to see.
      await this.detachThread();
    }
    this.detached = false;
    if (!client || this.state.phase !== 'ready') return;
    await this.attach(client, threadId);
  }

  /**
   * Drops the attachment; the thread stays shared on the host.
   *
   * The request waits one turn before it goes out, because a screen's unmount
   * is often followed by a mount of the same thread on the next commit: an
   * attach replaces the subscription, so sending the detach anyway would drop
   * the attachment the user just asked for. Detaches are also queued per
   * thread, so one that did go out is answered before a later attach is sent.
   */
  async detachThread(): Promise<void> {
    const client = this.client;
    const attached = this.state.attached;
    // Remembered even without a connection: the user does not want it back.
    this.detached = true;
    this.cancelPendingDetach();
    // Cleared here, not when the answer lands: a detach can never clear the
    // attachment of a thread the app has attached again since.
    this.store.setState({ attached: undefined, attachError: undefined });
    if (!client || !attached) return;
    const pending: PendingDetach = {
      threadId: attached.threadId,
      registrationEpoch: attached.registrationEpoch,
      client,
      settle: () => undefined,
    };
    await new Promise<void>((resolve) => {
      pending.settle = resolve;
      this.pendingDetach = pending;
      queueMicrotask(() => {
        if (this.pendingDetach !== pending) {
          resolve();
          return;
        }
        this.pendingDetach = undefined;
        void this.sendDetach(pending).then(resolve, resolve);
      });
    });
  }

  /** Asks for the live thread list again (`subscribe_threads`). */
  async refreshThreads(): Promise<RemoteResponse | undefined> {
    const client = this.client;
    if (!client || this.state.phase !== 'ready') return undefined;
    const response = await client.request({ type: 'subscribe_threads' });
    if (response.result.type === 'threads') {
      this.store.setState({
        threads: applyThreads(this.state.threads, {
          gatewayId: response.result.gatewayId,
          instanceId: response.result.instanceId,
          subscribed: response.result.subscribed,
          threads: response.result.threads,
          capabilities: response.result.capabilities,
        }),
        capabilities: response.result.capabilities,
      });
    }
    return response;
  }

  /**
   * Every thread saved on the host, newest first, from the paged
   * `list_saved_threads` operation. Pages are read until the host has no
   * more, up to [`MAX_SAVED_PAGES`], so the screen can group all projects.
   * Only a host that lists `saved_threads` answers it.
   */
  async refreshSavedThreads(options: { query?: string } = {}): Promise<void> {
    const client = this.client;
    if (!client || this.state.phase !== 'ready') return;
    if (!this.supports('saved_threads')) return;
    const current = this.state.savedThreads;
    this.store.setState({ savedThreads: { ...current, loading: true, error: undefined } });
    const collected: SavedThread[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < MAX_SAVED_PAGES; page += 1) {
        const response = await client.request({
          type: 'list_saved_threads',
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
          ...(options.query === undefined ? {} : { query: options.query }),
        });
        if (this.client !== client) return;
        if (response.result.type !== 'saved_threads') break;
        collected.push(...response.result.threads);
        cursor = response.result.nextCursor;
        if (!cursor) break;
      }
      const seen = new Set<ThreadId>();
      const threads = collected.filter((thread) => {
        if (seen.has(thread.threadId)) return false;
        seen.add(thread.threadId);
        return true;
      });
      this.store.setState({
        savedThreads: { threads, loaded: true, loading: false },
      });
    } catch (error) {
      if (this.client !== client) return;
      this.store.setState({
        savedThreads: {
          ...this.state.savedThreads,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }
  }

  /**
   * Opens a saved thread that no process holds: the host starts its owner and
   * shares it, and the app then attaches to it. A thread that is already
   * shared is answered at once. The host takes up to 15 seconds to answer.
   */
  async resumeThread(threadId: ThreadId): Promise<void> {
    const client = this.requireClient();
    const response = await client.request(
      { type: 'resume_thread' },
      { threadId, timeoutMs: this.threadStartTimeoutMs },
    );
    if (this.client !== client || response.result.type !== 'thread_resumed') return;
    const thread = response.result.thread;
    const held = this.state.threads;
    if (!held.threads.some((entry) => entry.threadId === thread.threadId)) {
      this.store.setState({ threads: { ...held, threads: [...held.threads, thread] } });
    }
    void this.refreshSavedThreads().catch(() => undefined);
    await this.selectThread(thread.threadId);
  }

  /**
   * Probes the routes ordered before the one in use and moves back to the
   * first that answers. Called every minute while connected, when the app
   * returns to the foreground, and when the network changes. A probe is a
   * short-lived second connection: it never replaces the working one unless
   * it authenticates as the same host.
   */
  async reprobeRoutes(): Promise<void> {
    const config = this.config;
    if (!config || this.stopped || this.state.phase !== 'ready') return;
    const addresses = dialPlan(config);
    const index = addresses.indexOf(this.state.address ?? '');
    if (index <= 0) return;
    for (const address of addresses.slice(0, index)) {
      if (this.stopped || this.state.phase !== 'ready') return;
      const client = new RemoteClient({
        transport: this.transport,
        sealedKey: parseSealedKey(config.sealedKey),
        requestTimeoutMs: this.requestTimeoutMs,
        newRequestId: this.newRequestId,
        now: this.now,
      });
      try {
        await this.open(client, config, address, FALLBACK_OPEN_TIMEOUT_MS);
        const identity = await this.signIn(client, config);
        client.close();
        if (config.gatewayId && identity.gatewayId !== config.gatewayId) continue;
        if (this.stopped || this.state.phase !== 'ready' || this.state.address === address) return;
        const routes = promoteRoute(
          config.routes ?? routesFrom(config.address, config.alternates),
          address,
        );
        // The route order may already name this address first; the live
        // connection is on a later one, so reconnect rather than `start`,
        // which would see the same order and do nothing.
        // A probe only reaches routes ordered before the one in use, so a
        // relay connection moves back to a direct route here.
        this.switchTo({
          ...config,
          ...(isRelayAddress(address)
            ? {}
            : {
                address,
                alternates: routes.slice(1).map((route) => route.address),
                routes,
              }),
        });
        return;
      } catch {
        client.close();
      }
    }
  }

  /** Schedules the next route probe; one timer, cleared by [`stopTimers`]. */
  private scheduleProbe(): void {
    if (this.stopped) return;
    this.clearProbe();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      void this.reprobeRoutes().finally(() => {
        if (this.state.phase === 'ready') this.scheduleProbe();
      });
    }, ROUTE_PROBE_INTERVAL_MS);
  }

  private clearProbe(): void {
    if (this.probeTimer !== undefined) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
  }

  /**
   * Whether the host lists a host-wide capability (`saved_threads`,
   * `session_changes`). Offer a feature only when its flag is here; before the
   * list has arrived nothing is listed, so a screen must wait for `ready`.
   */
  supports(capability: string): boolean {
    return this.state.capabilities.includes(capability);
  }

  // -------------------------------------------------------------------------
  // Actions on one thread
  //
  // Every action names the thread it is for, looks up that thread's current
  // `registration_epoch` (the host checks it under the same lock), and returns
  // the correlated response. The host's refusal is a `RemoteClientError` with
  // its protocol `code`; a local precondition is a `ConnectionActionError`.
  // -------------------------------------------------------------------------

  /**
   * Sends a prompt to a thread. `submit` starts a turn (refused with `busy`
   * while one runs), `steer` redirects the running turn, `queue` runs after it.
   */
  submitPrompt(
    threadId: ThreadId,
    text: string,
    mode: 'submit' | 'steer' | 'queue' = 'submit',
  ): Promise<RemoteResponse> {
    const operation: RemoteOperation =
      mode === 'steer'
        ? { type: 'steer', prompt: text }
        : mode === 'queue'
          ? { type: 'queue', prompt: text }
          : { type: 'submit_prompt', prompt: text };
    return this.mutateTo(threadId, operation);
  }

  /**
   * Cancels the running turn of a thread. The turn id is the one the app holds
   * for that thread's attachment, because the host checks the named turn.
   */
  async cancelTurn(threadId: ThreadId): Promise<RemoteResponse> {
    const attached = this.state.attached;
    const turnId = attached?.threadId === threadId ? attached.live?.turnId : undefined;
    if (!turnId) {
      throw new ConnectionActionError(
        'no_turn',
        'no turn is running on the thread this app has attached',
        threadId,
      );
    }
    return this.mutateTo(threadId, { type: 'cancel_turn', turnId });
  }

  /** Approves or denies the named approval batch of a thread. */
  async resolveApproval(
    threadId: ThreadId,
    batchId: string,
    choice: ApprovalChoice,
  ): Promise<RemoteResponse> {
    return this.mutateTo(threadId, { type: 'resolve_approval', batchId, choice });
  }

  /**
   * Answers a pending question. `questionId` is optional only when the thread
   * is the attached one: then the question the app holds is named.
   */
  async answerQuestion(
    threadId: ThreadId,
    answer: QuestionAnswer,
    questionId?: string,
  ): Promise<RemoteResponse> {
    const attached = this.state.attached;
    const id =
      questionId ??
      (attached?.threadId === threadId ? attached.pendingQuestion?.questionId : undefined);
    if (!id) {
      throw new ConnectionActionError(
        'no_question',
        'no question is pending on the thread this app has attached',
        threadId,
      );
    }
    return this.mutateTo(threadId, { type: 'answer_question', questionId: id, answer });
  }

  /**
   * Dismisses a pending question instead of answering it. Only a host whose
   * snapshot lists the `cancel_question` capability implements it.
   */
  async cancelQuestion(threadId: ThreadId, questionId?: string): Promise<RemoteResponse> {
    const attached = this.state.attached;
    const id =
      questionId ??
      (attached?.threadId === threadId ? attached.pendingQuestion?.questionId : undefined);
    if (!id) {
      throw new ConnectionActionError(
        'no_question',
        'no question is pending on the thread this app has attached',
        threadId,
      );
    }
    if (!this.canCancelQuestion(threadId)) {
      throw new ConnectionActionError(
        'unsupported',
        'the Mac does not let this app dismiss a question',
        threadId,
      );
    }
    return this.mutateTo(threadId, { type: 'cancel_question', questionId: id });
  }

  /** Whether the attached snapshot advertises `cancel_question`. */
  canCancelQuestion(threadId: ThreadId): boolean {
    const attached = this.state.attached;
    if (!attached || attached.threadId !== threadId) return false;
    return attached.capabilities.includes('cancel_question');
  }

  // -------------------------------------------------------------------------
  // Host-wide features
  //
  // Usage, the host's default harness/model/effort and a thread's pin or
  // settled state name no shared thread, so their operations carry no
  // envelope thread or epoch. Each is offered only when the host lists its
  // capability flag: an older Mac answers `unsupported_operation`, and the
  // screens hide the control instead.
  // -------------------------------------------------------------------------

  /** The last 30 days of tokens and reported cost (`get_usage`). */
  async getUsage(): Promise<UsageResult> {
    const client = this.requireClient();
    this.requireCapability('usage_summary', 'the Mac does not summarise its usage');
    const response = await client.request({ type: 'get_usage' });
    if (response.result.type !== 'usage') {
      throw new Error('The Mac did not answer with a usage summary.');
    }
    return response.result;
  }

  /** The host's default harness, model and effort (`get_settings`). */
  async getSettings(): Promise<SettingsResult> {
    const client = this.requireClient();
    this.requireCapability('settings_get', 'the Mac does not share its default harness');
    const response = await client.request({ type: 'get_settings' });
    if (response.result.type !== 'settings') {
      throw new Error('The Mac did not answer with its settings.');
    }
    return response.result;
  }

  /**
   * Writes the default harness, model or effort (`set_settings`). A field left
   * out keeps its current value on the host, so only what the user changed is
   * sent. Answers the complete settings after the write.
   */
  async setSettings(settings: HostSettings): Promise<SettingsResult> {
    const client = this.requireClient();
    this.requireCapability('settings_set', 'the Mac does not let this app change its settings');
    const response = await client.request({ type: 'set_settings', settings });
    if (response.result.type !== 'settings') {
      throw new Error('The Mac did not answer with its settings.');
    }
    return response.result;
  }

  /**
   * Pins or unpins a thread, shared or only saved. The mark is applied before
   * the request goes out so the list answers at once, and taken back if the
   * host refuses it.
   */
  async setThreadPinned(threadId: ThreadId, pinned: boolean): Promise<boolean> {
    const client = this.requireClient();
    this.requireCapability(
      pinned ? 'thread_pin' : 'thread_unpin',
      pinned
        ? 'the Mac does not let this app pin a thread'
        : 'the Mac does not let this app unpin a thread',
    );
    const before = this.state.threadMarks[threadId]?.pinned;
    this.setThreadMark(threadId, { pinned });
    try {
      const response = await client.request({
        type: pinned ? 'pin_thread' : 'unpin_thread',
        threadId,
      });
      const answered =
        response.result.type === 'thread_pinned' ? response.result.pinned : pinned;
      this.setThreadMark(threadId, { pinned: answered });
      return answered;
    } catch (error) {
      this.setThreadMark(threadId, { pinned: before });
      throw error;
    }
  }

  /** Settles a thread (`done`) or returns it to idle, with the same optimistic mark. */
  async setThreadSettled(threadId: ThreadId, settled: boolean): Promise<boolean> {
    const client = this.requireClient();
    this.requireCapability(
      settled ? 'thread_settle' : 'thread_unsettle',
      settled
        ? 'the Mac does not let this app settle a thread'
        : 'the Mac does not let this app reopen a thread',
    );
    const before = this.state.threadMarks[threadId]?.settled;
    this.setThreadMark(threadId, { settled });
    try {
      const response = await client.request({
        type: settled ? 'settle_thread' : 'unsettle_thread',
        threadId,
      });
      const answered =
        response.result.type === 'thread_settled' ? response.result.settled : settled;
      this.setThreadMark(threadId, { settled: answered });
      return answered;
    } catch (error) {
      this.setThreadMark(threadId, { settled: before });
      throw error;
    }
  }

  private setThreadMark(threadId: ThreadId, patch: { pinned?: boolean; settled?: boolean }): void {
    this.store.setState({ threadMarks: withMark(this.state.threadMarks, threadId, patch) });
  }

  private requireCapability(capability: string, message: string): void {
    if (!this.supports(capability)) {
      throw new ConnectionActionError('unsupported', message);
    }
  }

  /** One older page of the attached transcript, newest page first. */
  async getHistory(cursor: string | undefined, limit = 25): Promise<RemoteResponse> {
    const client = this.requireClient();
    const attached = this.requireAttached();
    const response = await client.request(
      { type: 'get_history', cursor, limit },
      { threadId: attached.threadId, registrationEpoch: attached.registrationEpoch },
    );
    if (response.result.type === 'history') {
      this.store.setState({
        attached: withHistory(this.state.attached ?? attached, response.result),
      });
    }
    return response;
  }

  /**
   * Re-reads the newest page of the attached transcript, without a cursor.
   *
   * `text_delta` has no message id and the transcript only changes with a
   * snapshot or a history page, so the answer a turn streamed becomes durable
   * only when this page is read. The pages the user already walked stay as
   * they are: this does not move `historyCursor`.
   */
  async refreshTail(threadId: ThreadId, limit = 25): Promise<RemoteResponse | undefined> {
    const client = this.client;
    const attached = this.state.attached;
    if (!client || this.state.phase !== 'ready') return undefined;
    if (!attached || attached.threadId !== threadId) return undefined;
    const response = await client.request(
      { type: 'get_history', limit },
      { threadId: attached.threadId, registrationEpoch: attached.registrationEpoch },
    );
    if (response.result.type === 'history') {
      const current = this.state.attached;
      // The user may have left or re-attached while the page was on its way.
      if (current && current.threadId === threadId) {
        this.store.setState({ attached: withTail(current, response.result) });
      }
    }
    return response;
  }

  /** One chunk of content another frame truncated. */
  async getContent(contentId: string, offset: number, maxBytes: number): Promise<RemoteResponse> {
    const attached = this.requireAttached();
    return this.requireClient().request(
      { type: 'get_content', contentId, offset, maxBytes },
      { threadId: attached.threadId, registrationEpoch: attached.registrationEpoch },
    );
  }

  /**
   * The attached thread's uncommitted changes (`get_changes`): what changed in
   * its workspace, with a bounded unified diff per file. Only a host that lists
   * the `session_changes` capability answers it, so the screens offer the
   * changes view only when `supports('session_changes')`.
   */
  async getChanges(threadId: ThreadId): Promise<RemoteResponse> {
    const attached = this.requireAttached();
    if (attached.threadId !== threadId) {
      throw new ConnectionActionError(
        'unknown_thread',
        'that thread is not the one this app has attached',
        threadId,
      );
    }
    if (!this.supports('session_changes')) {
      throw new ConnectionActionError(
        'unsupported',
        'the Mac does not share the changes of its workspaces',
        threadId,
      );
    }
    return this.requireClient().request(
      { type: 'get_changes' },
      { threadId, registrationEpoch: attached.registrationEpoch },
    );
  }

  /** The directories under `path` (the host's home when omitted). */
  async listDirectories(path?: string): Promise<RemoteResponse> {
    return this.requireClient().request({ type: 'list_directories', path });
  }

  /**
   * Asks the host to start a thread in `path` (a session owner may take a
   * minute). When `prompt` is given it is sent to the new thread after the
   * host answered; the created thread exists either way, so a prompt that
   * fails to send is returned in `promptError` instead of thrown.
   *
   * `create_thread` is a core operation with no capability flag in v1 for the
   * folder. The harness and model are a newer, optional part of it: they are
   * sent only when the host lists `thread_create_options`, and a host that does
   * not is never sent fields the contract does not define.
   */
  async createThread(
    path?: string,
    prompt?: string,
    options?: { harness?: string; model?: string },
  ): Promise<CreatedThread> {
    const client = this.requireClient();
    const takesOptions = this.supports('thread_create_options');
    const operation: RemoteOperation = {
      type: 'create_thread',
      path,
      ...(takesOptions && options?.harness !== undefined ? { harness: options.harness } : {}),
      ...(takesOptions && options?.model !== undefined ? { model: options.model } : {}),
    };
    const response = await client.request(operation, { timeoutMs: this.threadStartTimeoutMs });
    if (response.result.type !== 'thread_created') {
      throw new Error('The Mac did not say which thread it started.');
    }
    const created = response.result.thread;
    // The host registered the thread before answering, but the list push that
    // carries it may still be on its way. Hold it now, so a screen that opens
    // it at once can attach with its epoch instead of one it does not know.
    const held = this.state.threads;
    if (!held.threads.some((entry) => entry.threadId === created.threadId)) {
      this.store.setState({ threads: { ...held, threads: [...held.threads, created] } });
    }
    const result: CreatedThread = { threadId: created.threadId, response };
    if (prompt === undefined || prompt === '') return result;
    try {
      // The host registered the new thread before answering, so its epoch can
      // be used straight away instead of waiting for the list push.
      await client.request(
        { type: 'submit_prompt', prompt },
        { threadId: created.threadId, registrationEpoch: created.registrationEpoch },
      );
    } catch (error) {
      return { ...result, promptError: error };
    }
    return result;
  }

  /**
   * Pairs this device with the host at `address`, without touching the running
   * connection: one short-lived socket for the `pair` handshake. The token it
   * answers is returned once; the caller stores it and then calls `start()`.
   */
  async pair(attempt: PairingAttempt): Promise<PairedResult & { address: string }> {
    const addresses = candidateAddresses(attempt.address, attempt.alternates);
    // The key is stored before its public half is offered; a phone whose
    // secure store cannot keep one pairs with a token, as before keys.
    const key = await this.deviceKey?.().catch(() => undefined);
    // Only the socket's opening falls through to the next address: once one
    // is open, the secret has been offered and the answer is final.
    const { address, value: client } = await dialFirst(
      addresses.length > 0 ? addresses : [attempt.address],
      async (address, openTimeoutMs) => {
        const client = new RemoteClient({
          transport: this.transport,
          sealedKey: parseSealedKey(attempt.sealedKey),
          requestTimeoutMs: attempt.timeoutMs ?? this.requestTimeoutMs,
          newRequestId: this.newRequestId,
          now: this.now,
        });
        try {
          await client.connect(gatewayUrl(address), openTimeoutMs);
        } catch (error) {
          client.close();
          throw error;
        }
        return client;
      },
    );
    try {
      const paired = await client.pair(
        {
          method: attempt.method,
          secret: attempt.secret,
          deviceName: attempt.deviceName,
          installId: attempt.installId,
          ...(key ? { publicKey: key.publicKey } : {}),
        },
        attempt.timeoutMs ?? this.requestTimeoutMs,
      );
      return { ...paired, address };
    } finally {
      client.close();
    }
  }

  /** The outcome of a lost mutation, by its original request id. */
  async requestStatus(targetRequestId: RequestId): Promise<RemoteResponse> {
    const uncertain = this.uncertain.get(targetRequestId);
    const attached = this.state.attached;
    return this.requireClient().requestStatus(targetRequestId, {
      threadId: uncertain?.threadId ?? attached?.threadId,
      registrationEpoch: uncertain?.registrationEpoch ?? attached?.registrationEpoch,
    });
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  /** Drops the working connection and dials `config` again, at once. */
  private switchTo(config: HostCredentials): void {
    this.stopTimers();
    this.cancelPendingDetach();
    const previous = this.client;
    this.client = undefined;
    previous?.close();
    this.config = config;
    this.stopped = false;
    this.detached = false;
    this.store.setState({ attempt: 0, failure: undefined, retryAt: undefined });
    void this.beginAttempt();
  }

  private async beginAttempt(): Promise<void> {
    const config = this.config;
    if (!config || this.stopped) return;
    const attempt = this.state.attempt + 1;
    this.store.setState({
      phase: 'connecting',
      attempt,
      failure: undefined,
      retryAt: undefined,
      address: config.address,
    });

    const candidates = dialPlan(config);
    const addresses = candidates.length > 0 ? candidates : [config.address];
    // The first address is only passed over when it did not open, so reaching
    // the end of the list means at least one address was unreachable.
    let unreachable: RemoteClientError | undefined;
    for (const [index, address] of addresses.entries()) {
      const isFallback = index > 0;
      const outcome = await this.tryAddress(
        config,
        address,
        openTimeoutFor(index, addresses.length),
        isFallback,
        index === addresses.length - 1,
      );
      if (outcome.kind === 'done' || outcome.kind === 'superseded') return;
      if (outcome.kind === 'failed') {
        if (
          outcome.error instanceof RemoteClientError &&
          outcome.error.code === 'key_required' &&
          !config.keyAuth &&
          this.deviceKey &&
          this.config === config
        ) {
          // The host already holds this device's key (registered on a
          // connection whose answer was not kept): sign in with it instead.
          this.config = { ...config, keyAuth: true };
          this.store.setState({ keyAuth: true });
          void this.beginAttempt();
          return;
        }
        this.handleFailure(outcome.error);
        return;
      }
      // `next`: this address did not open, or a fallback address answered as
      // a host that is not this one. Try the next one before giving up.
      if (isUnreachable(outcome.error)) unreachable = outcome.error;
    }
    // A refusal at a fallback address is not this host's verdict, so what is
    // reported is that the host could not be reached, and reconnecting goes on.
    const failure =
      unreachable ?? new RemoteClientError('socket_error', 'no address could be reached');
    this.handleFailure(
      addresses.length > 1 ? new UnreachableAddressesError(addresses, failure) : failure,
    );
  }

  /**
   * One address of one attempt: open, authenticate, and on success make this
   * the connection. A fallback address that opens but answers as another host,
   * or refuses the token, is passed over rather than trusted: on another
   * network the same LAN address can belong to a different machine, and its
   * refusal says nothing about this device's pairing.
   */
  private async tryAddress(
    config: HostCredentials,
    address: string,
    openTimeoutMs: number | undefined,
    isFallback: boolean,
    isLast: boolean,
  ): Promise<
    | { kind: 'done' }
    | { kind: 'superseded' }
    | { kind: 'next'; error: unknown }
    | { kind: 'failed'; error: unknown }
  > {
    /**
     * Until the socket opens, a failure is this address's, not the
     * connection's, unless no address is left to try.
     */
    let opened = false;
    const client = new RemoteClient({
      transport: this.transport,
      sealedKey: parseSealedKey(config.sealedKey),
      requestTimeoutMs: this.requestTimeoutMs,
      newRequestId: this.newRequestId,
      now: this.now,
      onFrame: (frame) => {
        if (this.client === client) this.handleFrame(frame);
      },
      onClosed: (error) => {
        // A relay that never opened is reported by the attempt instead, with
        // what its refusal most likely means.
        const reports = opened || (isLast && !isRelayAddress(address));
        if (this.client === client && reports) this.handleClosed(error);
      },
    });
    this.client = client;

    if (isFallback) this.store.setState({ address });
    try {
      await this.open(client, config, address, openTimeoutMs);
      opened = true;
      if (this.client !== client) return { kind: 'superseded' };
      this.store.setState({ phase: 'authenticating', address });
      const identity = await this.signIn(client, config);
      if (this.client !== client) return { kind: 'superseded' };
      if (config.gatewayId && config.gatewayId !== identity.gatewayId) {
        // A different host answered at the same address: do not trust it.
        this.abandon(client);
        const failure = new RemoteClientError(
          'rejected',
          'the host that answered is not the one this device paired with',
          { code: 'host_changed' },
        );
        if (isFallback) return { kind: 'next', error: failure };
        this.failPermanently({ kind: 'host_changed', message: failure.message });
        return { kind: 'done' };
      }
      const keyAuth = config.keyAuth === true || identity.keyRegistered === true;
      if (this.config === config) {
        // This address answered: try it first next time, and keep every route
        // the host reports alongside the ones the QR code gave. A relay is
        // never promoted: it stays the last resort.
        const known = promoteRoute(
          config.routes ?? routesFrom(config.address, config.alternates),
          address,
        );
        const routes = mergeRoutes(identity.routes ?? [], known);
        const first = routes[0]?.address ?? address;
        this.config = {
          ...config,
          address: first,
          alternates: routes.slice(1).map((route) => route.address),
          routes,
          relays: mergeRelays(config.relays, relayRoutesOf(identity.routes)),
          keyAuth,
        };
      }
      this.store.setState({
        phase: 'ready',
        attempt: 0,
        failure: undefined,
        retryAt: undefined,
        gatewayId: identity.gatewayId,
        instanceId: identity.instanceId,
        hostName: identity.hostName ?? config.hostName,
        address,
        routes: this.config?.routes ?? config.routes,
        relays: this.config?.relays ?? config.relays,
        keyAuth,
      });
      await this.afterReady(client);
      return { kind: 'done' };
    } catch (error) {
      if (this.client !== client) return { kind: 'superseded' };
      this.abandon(client);
      if (!opened && isUnreachable(error)) return { kind: 'next', error };
      if (
        isFallback &&
        error instanceof RemoteClientError &&
        TERMINAL_CODES.has(error.code ?? '')
      ) {
        return { kind: 'next', error };
      }
      return { kind: 'failed', error };
    }
  }

  /**
   * Opens `client` to one route: a `host:port` directly, or a relay route by
   * its signed dial. A relay is dialled only for a host with a `sealed_key`,
   * so the client seals the socket before any frame crosses it.
   */
  private async open(
    client: RemoteClient,
    config: HostCredentials,
    address: string,
    openTimeoutMs: number | undefined,
  ): Promise<void> {
    if (!isRelayAddress(address)) {
      await client.connect(gatewayUrl(address), openTimeoutMs);
      return;
    }
    if (!parseSealedKey(config.sealedKey) || !config.keyAuth || !this.deviceKey) {
      // `dialPlan` never lists one then; this keeps it so if that changes.
      throw new RemoteClientError('socket_error', 'a relay is only dialled sealed, by key', {
        code: 'relay_unsealed',
      });
    }
    const key = await this.deviceKey();
    const fetcher = this.fetch ?? defaultFetch();
    if (!fetcher) {
      throw new RemoteClientError('socket_error', 'this build cannot reach a relay', {
        code: 'relay_unreachable',
      });
    }
    const url = await prepareRelayDial({
      address,
      machine: config.gatewayId ?? '',
      key,
      fetch: fetcher,
    });
    try {
      await client.connect(url, openTimeoutMs);
    } catch (error) {
      // The relay refused the upgrade with an HTTP status React Native does
      // not expose, or the socket never opened: say what that likely means.
      if (isUnreachable(error)) {
        throw new RemoteClientError('socket_error', RELAY_SOCKET_FAILED, {
          code: 'relay_socket_failed',
        });
      }
      throw error;
    }
  }

  /**
   * The handshake on an open socket. A host that took this device's key gets
   * `describe` and a signature of its challenge; any other gets the token,
   * with the public key beside it so a `key_auth` host can take it.
   */
  private async signIn(client: RemoteClient, config: HostCredentials) {
    if (config.keyAuth) {
      if (!this.deviceKey) {
        throw new RemoteClientError(
          'handshake_rejected',
          'This phone has no device key for this computer. Pair it again.',
          { code: KEY_UNSUPPORTED },
        );
      }
      const key = await this.deviceKey();
      const described = await client.describe();
      if (!described.challenge) {
        throw new RemoteClientError(
          'handshake_rejected',
          'The computer no longer accepts this phone’s key. Pair it again.',
          { code: KEY_UNSUPPORTED },
        );
      }
      return client.authenticate({
        deviceId: config.deviceId,
        signature: key.sign(
          authSignedMessage(described.gatewayId, described.challenge, config.deviceId),
        ),
      });
    }
    const key = await this.deviceKey?.().catch(() => undefined);
    return client.authenticate({
      deviceId: config.deviceId,
      token: config.token,
      ...(key ? { publicKey: key.publicKey } : {}),
    });
  }

  /**
   * Everything a fresh connection must restore: mutations with a lost outcome,
   * the thread list, and the attachment with its cursor.
   */
  private async afterReady(client: RemoteClient): Promise<void> {
    const resolving = this.resolveUncertain(client);
    // The list first: an attach names the epoch the host shares the thread
    // under now, and a re-share while the app was away changed it.
    await this.refreshThreads().catch(() => undefined);
    if (this.client !== client) return;
    // Every thread on the host, not only the shared ones: the list screen
    // groups them by project and reopens a saved one. It is asked for in
    // parallel: a host that does not answer it must not hold up the attach.
    void this.refreshSavedThreads().catch(() => undefined);
    this.scheduleProbe();
    const threadId = this.detached
      ? undefined
      : (this.state.attached?.threadId ?? this.state.selectedThreadId);
    if (threadId) {
      await this.attach(client, threadId).catch(() => undefined);
    }
    await resolving.catch(() => undefined);
  }

  /**
   * Asks the host what became of each uncertain mutation. It never re-sends
   * one: `get_request_status` applies nothing, and the host's answer is final.
   */
  private async resolveUncertain(client: RemoteClient): Promise<void> {
    for (const requestId of [...this.uncertain.keys()]) {
      const mutation = this.uncertain.get(requestId);
      if (!mutation) continue;
      try {
        const response = await client.requestStatus(requestId, {
          threadId: mutation.threadId,
          registrationEpoch: mutation.registrationEpoch,
        });
        if (response.result.type !== 'request_status') {
          this.uncertain.delete(requestId);
          continue;
        }
        const { receipt, result } = response.result;
        if (receipt === 'received') {
          // The terminal has it and has not decided yet: ask again next time.
          continue;
        }
        this.uncertain.delete(requestId);
        this.recordOutcome(requestId, receipt, result);
      } catch (error) {
        if (
          error instanceof RemoteClientError &&
          (error.code === 'not_found' || error.code === 'stale_thread')
        ) {
          // No live terminal can answer for it any more; `unknown` is final.
          this.uncertain.delete(requestId);
          this.recordOutcome(requestId, 'unknown', undefined);
          continue;
        }
        // The connection went away: keep it for the next attempt.
      }
    }
  }

  private recordOutcome(
    requestId: RequestId,
    receipt: string,
    result: RemoteResponse['result'] | undefined,
  ) {
    const detail =
      result === undefined
        ? receipt
        : result.type === 'error'
          ? result.code
          : result.type;
    this.store.setState({
      outcomes: [
        ...this.state.outcomes.slice(-19),
        { requestId, receipt, detail, at: this.now() },
      ],
    });
  }

  /**
   * Attaches the thread, offering the cursor the app holds for it.
   *
   * A `stale_thread` refusal means the thread was shared again under a new
   * `registration_epoch`: the list is read again and the attach is retried once
   * with the epoch it now carries. `not_found` means no terminal shares it any
   * more, so the selection goes; anything else is put in the store for the UI.
   */
  private async attach(client: RemoteClient, threadId: ThreadId): Promise<void> {
    // An explicit detach wins over an attach the connection scheduled behind it.
    if (this.detached) return;
    this.attachingThreads.add(threadId);
    try {
      const first = await this.serialize(threadId, () => this.attachOnce(client, threadId));
      if (first === 'stale') {
        if (this.client !== client || this.detached) return;
        await this.refreshThreads().catch(() => undefined);
        if (this.client !== client || this.detached) return;
        const second = await this.serialize(threadId, () => this.attachOnce(client, threadId));
        if (second === 'stale') {
          // The thread moved on again: say so instead of retrying in a loop.
          this.store.setState({
            attachError: {
              kind: 'rejected',
              message: 'the thread is still shared under another registration epoch',
              code: 'stale_thread',
            },
          });
        }
      }
    } finally {
      this.attachingThreads.delete(threadId);
    }
  }

  /** One attach request; `'stale'` asks the caller to retry once. */
  private async attachOnce(
    client: RemoteClient,
    threadId: ThreadId,
  ): Promise<'attached' | 'stale'> {
    // Another thread was selected while this attach waited its turn: nothing to
    // do for this one, and attaching it would replace the subscription.
    if (!this.isCurrentSelection(threadId)) return 'attached';
    let target = this.attachTarget(threadId);
    if (!target) {
      // Right after `thread_created`, or on a cold start with a deep link, the
      // list may not carry the thread yet. An attach without an epoch is
      // invalid, so read the list and only then decide.
      const listed = await this.refreshThreads().catch(() => undefined);
      if (this.client !== client) return 'attached';
      if (this.detached || !this.isCurrentSelection(threadId)) return 'attached';
      target = this.attachTarget(threadId);
      if (!target) {
        if (this.isCurrentSelection(threadId)) {
          if (listed?.result.type === 'threads') {
            // The host answered the list and does not share this thread.
            this.store.setState({
              attached: undefined,
              selectedThreadId: undefined,
              droppedThreadId: threadId,
              attachError: undefined,
            });
          } else {
            // The list could not be read: say so, and let the user try again.
            this.store.setState({
              attachError: {
                kind: 'rejected',
                message: 'the Mac did not list its threads',
                code: 'not_found',
              },
            });
          }
        }
        return 'attached';
      }
    }
    try {
      const response = await client.request(
        { type: 'attach_thread', resume: target.resume },
        { threadId, registrationEpoch: target.registrationEpoch },
      );
      // The user tapped another thread while this one was on its way: that
      // selection owns the attachment now, so this answer is dropped.
      if (this.client !== client || !this.isCurrentSelection(threadId)) return 'attached';
      if (response.result.type === 'attached') {
        this.store.setState({
          attached: attachedFromSnapshot(response.result),
          attachError: undefined,
        });
      } else if (response.result.type === 'resumed') {
        // The gateway replayed exactly what was missed; the held state stands,
        // now under this gateway instance's identity.
        const state = this.state;
        if (state.attached) {
          this.store.setState({
            attached: {
              ...state.attached,
              gatewayId: response.result.gatewayId,
              instanceId: response.result.instanceId ?? state.attached.instanceId,
            },
            attachError: undefined,
          });
        }
      }
      return 'attached';
    } catch (error) {
      if (this.client !== client) return 'attached';
      const code = error instanceof RemoteClientError ? error.code : undefined;
      if (code === 'stale_thread') return 'stale';
      if (!this.isCurrentSelection(threadId)) return 'attached';
      if (code === 'not_found') {
        // No terminal shares this thread: nothing to attach to. The screen can
        // say so from the answer, not from a missing selection.
        this.store.setState({
          attached: undefined,
          selectedThreadId: undefined,
          droppedThreadId: threadId,
          attachError: undefined,
        });
        return 'attached';
      }
      this.store.setState({
        attachError: {
          kind: error instanceof RemoteClientError ? error.kind : 'unknown',
          message: error instanceof Error ? error.message : String(error),
          ...(code === undefined ? {} : { code }),
        },
      });
      return 'attached';
    }
  }

  private handleFrame(frame: RemoteFrame): void {
    switch (frame.kind) {
      case 'threads': {
        const held = this.state.attached;
        const threads = applyThreads(this.state.threads, {
          gatewayId: frame.gatewayId,
          instanceId: frame.instanceId,
          threads: frame.threads,
        });
        this.store.setState({ threads, capabilities: threads.capabilities });
        // A push can carry a new registration epoch for the thread on screen:
        // the terminal shared it again, and nothing held for the old one
        // applies, so the attachment is rebuilt under the new epoch.
        const known = held && threads.threads.find((entry) => entry.threadId === held.threadId);
        if (
          held &&
          known &&
          known.registrationEpoch !== held.registrationEpoch &&
          !this.attachingThreads.has(held.threadId) &&
          !this.detached
        ) {
          const client = this.client;
          if (client && this.state.phase === 'ready') {
            // Nothing held for the old epoch applies to the new one, so the
            // attachment is dropped and rebuilt from a fresh snapshot.
            this.store.setState({ attached: undefined });
            void this.attach(client, held.threadId);
          }
        }
        return;
      }
      case 'event': {
        const attached = this.state.attached;
        if (!attached || attached.threadId !== frame.threadId) return;
        const next = applyEventFrame(attached, frame);
        if (next === attached) return;
        this.store.setState({ attached: next });
        // The host ended the subscription: the attachment goes, and the app
        // follows the thread again only when the terminal still shares it.
        if (next.closed) {
          this.handleThreadClosed(next.threadId, next.closed);
          return;
        }
        // A gap the rules do not explain: attach again without a cursor, which
        // makes the gateway answer with a fresh snapshot.
        if (next.needsAttach === 'sequence_gap' && !next.awaitingSnapshot) {
          const client = this.client;
          if (client && this.state.phase === 'ready') {
            void this.attach(client, next.threadId);
          }
          return;
        }
        // `text_delta` has no message id: an answer is durable only once the
        // transcript carries it, so the tail is read again now that the turn
        // has ended.
        if (frame.event.type === 'turn_finished') {
          void this.refreshTail(next.threadId).catch(() => undefined);
        }
        return;
      }
      case 'response':
      case 'connection_error':
      case 'unknown':
        // Late or unsolicited; the correlated path and `onClosed` handle these.
        return;
      default:
        return;
    }
  }

  /**
   * The host closed the subscription. `thread_changed` means the terminal
   * switched threads and shares this one again under a new epoch, so the app
   * reads the list and re-attaches; every other reason (sharing disabled, the
   * owner exited, an unknown newer one) means there is nothing left to follow.
   */
  private handleThreadClosed(threadId: ThreadId, reason: ThreadCloseReason): void {
    this.store.setState({ attached: undefined, attachError: undefined });
    if (reason !== 'thread_changed') return;
    const client = this.client;
    if (!client || this.state.phase !== 'ready') return;
    void (async () => {
      await this.refreshThreads().catch(() => undefined);
      if (this.client !== client || this.detached) return;
      await this.attach(client, this.state.selectedThreadId ?? threadId);
    })();
  }

  private handleClosed(error: RemoteClientError): void {
    this.scheduleReconnect(error);
  }

  private handleFailure(error: unknown): void {
    const failure =
      error instanceof RemoteClientError
        ? { kind: error.kind, message: error.message, code: error.code }
        : {
            kind: 'unknown',
            message: error instanceof Error ? error.message : String(error),
          };
    if (TERMINAL_CODES.has(failure.code ?? '') || failure.kind === 'unsupported_version') {
      this.failPermanently(failure);
      return;
    }
    this.scheduleReconnect(failure);
  }

  private failPermanently(failure: { kind: string; message: string; code?: string }): void {
    this.stopped = true;
    this.stopTimers();
    this.store.setState({ phase: 'failed', failure, retryAt: undefined });
  }

  private scheduleReconnect(failure: { kind: string; message: string; code?: string }): void {
    if (this.stopped || !this.config) return;
    this.stopTimers();
    const attempt = Math.max(1, this.state.attempt);
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      // The automatic attempts are used up: the app says so and waits for the
      // user, rather than knocking at a gateway that is not coming back.
      const client = this.client;
      this.client = undefined;
      this.attachUncertain(client);
      client?.close();
      this.failPermanently(failure);
      return;
    }
    const delay = this.backoffDelay(attempt);
    const client = this.client;
    this.client = undefined;
    this.attachUncertain(client);
    this.store.setState({
      phase: 'reconnecting',
      failure,
      attempt,
      retryAt: this.now() + delay,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) return;
      void this.beginAttempt();
    }, delay);
  }

  /** Half the ceiling plus half of it at random, so clients spread out. */
  private backoffDelay(attempt: number): number {
    const ceiling = Math.min(
      this.reconnect.maxDelayMs,
      this.reconnect.baseDelayMs * 2 ** attempt,
    );
    return Math.round(ceiling / 2 + (ceiling / 2) * this.random());
  }

  private stopTimers(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.clearProbe();
  }

  /**
   * Whether `next` names a different host than the one whose credentials are
   * held: another address, or another gateway at the same one.
   */
  private isAnotherHost(current: HostCredentials, next: HostCredentials): boolean {
    if (current.gatewayId !== undefined && next.gatewayId !== undefined) {
      // One gateway at another of its addresses is the same host.
      return current.gatewayId !== next.gatewayId;
    }
    return current.address !== next.address;
  }

  /**
   * Runs one attach or detach after the ones asked for the same thread before
   * it. The host must see them in that order: a detach that is still on its
   * way when the thread is selected again would otherwise drop the attachment
   * that replaced it.
   */
  private serialize<T>(threadId: ThreadId, run: () => Promise<T>): Promise<T> {
    const previous = this.threadQueue.get(threadId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.threadQueue.set(threadId, settled);
    void settled.then(() => {
      if (this.threadQueue.get(threadId) === settled) this.threadQueue.delete(threadId);
    });
    return next;
  }

  /** Sends one detach in its thread's queue; dropping it is best effort. */
  private async sendDetach(pending: PendingDetach): Promise<void> {
    await this.serialize(pending.threadId, () =>
      pending.client.request(
        { type: 'detach_thread' },
        { threadId: pending.threadId, registrationEpoch: pending.registrationEpoch },
      ),
      // The connection ending drops the subscription too.
    ).catch(() => undefined);
  }

  /** Calls off a deferred detach, by thread or whichever one is waiting. */
  private cancelPendingDetach(threadId?: ThreadId): void {
    const pending = this.pendingDetach;
    if (!pending) return;
    if (threadId !== undefined && pending.threadId !== threadId) return;
    this.pendingDetach = undefined;
    pending.settle();
  }

  private abandon(client: RemoteClient): void {
    if (this.client === client) this.client = undefined;
    this.attachUncertain(client);
    client.close();
  }

  /** Carries a connection's uncertain mutations into the manager's book. */
  private attachUncertain(client: RemoteClient | undefined): void {
    if (!client) return;
    for (const mutation of client.uncertainMutations()) {
      this.uncertain.set(mutation.requestId, mutation);
    }
  }

  /**
   * What an attach needs: the epoch the host currently shares the thread under,
   * and a resume cursor only when the held state belongs to that same epoch.
   *
   * The list is fresher than the attachment: a thread shared again while the
   * app was away carries a new epoch there, and resuming under the old one is
   * refused as stale. `undefined` means neither the list nor the attachment
   * names the thread yet.
   */
  private attachTarget(threadId: ThreadId):
    | {
        registrationEpoch: number;
        resume?: {
          gatewayId: string;
          instanceId?: string;
          lastSequence: number;
          snapshotId?: string;
        };
      }
    | undefined {
    const held = this.state.attached;
    const heldEpoch = held?.threadId === threadId ? held.registrationEpoch : undefined;
    const known = this.state.threads.threads.find((entry) => entry.threadId === threadId);
    const registrationEpoch = known?.registrationEpoch ?? heldEpoch;
    if (registrationEpoch === undefined) return undefined;
    const sameEpoch = heldEpoch !== undefined && heldEpoch === registrationEpoch;
    const resume =
      held && held.threadId === threadId && !held.needsAttach && sameEpoch
        ? {
            gatewayId: held.gatewayId,
            instanceId: held.instanceId,
            lastSequence: held.sequence,
            snapshotId: held.snapshotId,
          }
        : undefined;
    return { registrationEpoch, resume };
  }

  /** Whether `threadId` is still the thread the user (or the connection) wants. */
  private isCurrentSelection(threadId: ThreadId): boolean {
    const requested = this.state.selectedThreadId ?? this.state.attached?.threadId;
    return requested === threadId;
  }

  private async mutateTo(
    threadId: ThreadId,
    operation: RemoteOperation,
  ): Promise<RemoteResponse> {
    const client = this.requireClient();
    const target = this.targetThread(threadId);
    return client.request(operation, {
      threadId: target.threadId,
      registrationEpoch: target.registrationEpoch,
    });
  }

  /**
   * The envelope fields one thread's operation needs: its id and the epoch the
   * host currently shares it under, from the attachment or the thread list.
   */
  private targetThread(threadId: ThreadId): {
    threadId: ThreadId;
    registrationEpoch: number;
  } {
    const attached = this.state.attached;
    if (attached && attached.threadId === threadId) {
      return { threadId, registrationEpoch: attached.registrationEpoch };
    }
    const known = this.state.threads.threads.find((entry) => entry.threadId === threadId);
    if (known) return { threadId, registrationEpoch: known.registrationEpoch };
    throw new ConnectionActionError(
      'unknown_thread',
      'the thread is not shared by the connected host',
      threadId,
    );
  }

  private requireClient(): RemoteClient {
    if (!this.client || this.state.phase !== 'ready') {
      throw new ConnectionActionError(
        'not_connected',
        'the app is not connected to a host',
      );
    }
    return this.client;
  }

  private requireAttached() {
    const attached = this.state.attached;
    if (!attached) throw new Error('no thread is attached');
    return attached;
  }
}

/** Whether two credentials name the same addresses, in the same order. */
function sameAddresses(left: HostCredentials, right: HostCredentials): boolean {
  const a = dialPlan(left);
  const b = dialPlan(right);
  return a.length === b.length && a.every((address, index) => address === b[index]);
}

/**
 * The addresses of one host in the order they are tried: its routes when it
 * has them, else the primary address and its fallbacks.
 */
function orderedAddresses(config: HostCredentials): string[] {
  const routes = addressesOf(config.routes);
  return routes.length > 0 ? routes : candidateAddresses(config.address, config.alternates);
}

/**
 * Every route of one host in the order it is dialled: the direct routes,
 * then its relays when the host is sealed and signs this device in by key.
 */
export function dialPlan(config: HostCredentials): string[] {
  return dialOrder({
    direct: orderedAddresses(config),
    relays: config.relays,
    sealedKey: parseSealedKey(config.sealedKey) ? config.sealedKey : undefined,
    keyAuth: config.keyAuth,
  });
}

/** The runtime's `fetch`, when it has one. */
function defaultFetch(): RelayFetch | undefined {
  const global = globalThis as { fetch?: RelayFetch };
  return typeof global.fetch === 'function' ? global.fetch.bind(globalThis) : undefined;
}
