/**
 * Mock remote gateway, pairing challenges, connect requests, and device access
 * for `_rustcode/remote*` and `_mock/remote/*`. Split out of `acp/mock.ts`.
 */

import { arr, type Json, type JsonObject, num, obj, str } from "./jsonrpc";
import type { MockConnectRequest, MockOptions } from "./mockFixtures";
import { mockQrRows } from "./mockGit";
import type { MockThread } from "./mockSeeds";
import { setMockAccess } from "./mockTransfer";

export interface MockRemoteHost {
  readonly delay: number;
  threads(): MockThread[];
  thread(id: unknown): MockThread;
  sleep(ms?: number): Promise<void>;
}

const REMOTE_METHODS = new Set([
  "_rustcode/remote",
  "_rustcode/remote/start",
  "_rustcode/remote/pair",
  "_rustcode/remote/connect_code",
  "_rustcode/remote/answer",
  "_rustcode/remote/revoke",
  "_rustcode/remote/stop",
  "_rustcode/remote/access",
  "_mock/remote/askToConnect",
  "_mock/remote/enterCode",
]);

export function isMockRemoteMethod(method: string): boolean {
  return REMOTE_METHODS.has(method);
}

/**
 * Remote access (docs/remote.md), as the engine's gateway reports it: a
 * machine-wide switch and gateway, the threads this app shared (whatever
 * harness runs them), one paired phone, and the pairing offer while it
 * lasts. `refused` holds the threads the host turns down and why, which the
 * machine's answer counts as `notShared` and a thread's answer names.
 */
export class MockRemote {
  private enabled = false;
  private shared = new Set<string>();
  private gateway: JsonObject | null = null;
  private devices: JsonObject[] = [
    {
      id: "7c1f3a2b",
      name: "Lars's iPhone",
      kind: "phone",
      platform: "ios",
      lastSeenAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    },
  ];
  private offer: JsonObject | null = null;
  private pairingDue = false;
  private pairingError: string | null = null;
  private refused = new Map<string, string>();
  /** Connections the gateway turned away, newest first (`refusedConnections`). */
  private refusedConnections: JsonObject[] = [];
  /** Phones asking to connect, as the gateway holds them (`remote_gateway/connect.rs`). */
  private connect: MockConnectRequest[] = [];
  /** Requests that ended, oldest first, as the gateway keeps its last eight. */
  private endedConnect: { id: string; deviceName: string; end: string; deviceId?: string; at: number }[] = [];
  /** The open connect code for another computer, apart from the challenge (`pairing.rs`). */
  private machineOffer: { serial: number; expiresAt: number } | null = null;
  private machineSerial = 0;

  constructor(
    private readonly options: MockOptions,
    threads: MockThread[],
  ) {
    if (options.remote === "connect") {
      this.enabled = true;
      this.gateway = this.remoteGateway();
      for (const open of threads) this.shared.add(open.id);
      this.askToConnect("Lars's Pixel", "android", "192.168.1.31");
    }
    if (options.remote === "refused") {
      this.enabled = true;
      this.gateway = this.remoteGateway();
      for (const open of threads) this.shared.add(open.id);
      // One of each refusal the owner can act on, newest first, as the gateway
      // keeps them (`remote_gateway/gateway.rs`).
      this.refusedConnections = [
        {
          reason: "unsupported_version",
          attempts: 3,
          deviceName: "Lars's iPhone",
          deviceKind: "phone",
          platform: "ios",
          // The phone build from issue 3301: a protocol version this Mac does not speak.
          protocolVersion: 0,
          supportedVersions: [1],
          remoteAddr: "192.168.1.31",
          refusedSecsAgo: 40,
        },
        {
          reason: "pairing_failed",
          attempts: 1,
          deviceName: "Pixel 8",
          deviceKind: "phone",
          platform: "android",
          supportedVersions: [],
          remoteAddr: "192.168.1.72",
          refusedSecsAgo: 190,
        },
        {
          reason: "unauthorized",
          attempts: 1,
          deviceKind: "phone",
          platform: "android",
          supportedVersions: [],
          remoteAddr: "192.168.1.44",
          refusedSecsAgo: 320,
        },
        {
          reason: "unexpected_origin",
          attempts: 2,
          deviceKind: "phone",
          platform: "unknown",
          supportedVersions: [],
          remoteAddr: "192.168.1.72",
          refusedSecsAgo: 500,
        },
      ];
    }
  }

  /** A phone (or a desktop app) on the network asks to connect, as `connect_request` does at the gateway. */
  private askToConnect(
    deviceName: string,
    platform: string,
    remoteAddr: string,
    deviceKind = "phone",
  ): string {
    const id = Math.random().toString(16).slice(2, 18).padEnd(16, "0");
    const now = Date.now();
    this.connect.push({
      id,
      deviceName,
      deviceKind,
      platform,
      remoteAddr,
      createdAt: now,
      expiresAt: now + 120_000,
      state: "pending",
    });
    return id;
  }

  private endConnect(id: string, end: string, deviceId?: string) {
    const request = this.connect.find((entry) => entry.id === id);
    if (!request) return;
    this.connect = this.connect.filter((entry) => entry !== request);
    this.endedConnect.push({ id, deviceName: request.deviceName, end, deviceId, at: Date.now() });
    this.endedConnect = this.endedConnect.slice(-8);
  }

  /** The phone enters the code the app showed: it pairs, as a new device. */
  private enterConnectCode(): boolean {
    const request = this.connect.find((entry) => entry.state === "approved");
    if (!request) return false;
    const deviceId = Math.random().toString(16).slice(2, 10).padEnd(8, "0");
    this.devices.push({
      id: deviceId,
      name: request.deviceName,
      kind: request.deviceKind,
      platform: request.platform,
      lastSeenAt: new Date().toISOString(),
    });
    this.endConnect(request.id, "paired", deviceId);
    return true;
  }

  private connectRequestsJson(): JsonObject {
    const now = Date.now();
    for (const request of [...this.connect]) {
      if (request.expiresAt <= now) this.endConnect(request.id, "expired");
    }
    return {
      connectRequests: this.connect.map((request) => ({
        id: request.id,
        deviceName: request.deviceName,
        deviceKind: request.deviceKind,
        platform: request.platform,
        remoteAddr: request.remoteAddr,
        ageSecs: Math.floor((now - request.createdAt) / 1000),
        expiresInSecs: Math.max(0, Math.floor((request.expiresAt - now) / 1000)),
        state: request.state,
      })),
      endedConnectRequests: this.endedConnect.map((ended) => {
        const entry: JsonObject = {
          id: ended.id,
          deviceName: ended.deviceName,
          end: ended.end,
          endedSecsAgo: Math.floor((now - ended.at) / 1000),
        };
        if (ended.deviceId) entry.deviceId = ended.deviceId;
        return entry;
      }),
    };
  }

  /**
   * The gateway as the engine names it: the phones connected to it and the
   * ones attached to the thread being read, both by name (arrays, as
   * `acp/remote.rs` sends them), and whether anything is connected at all.
   */
  private remoteGateway(): JsonObject {
    const connected = this.options.remote !== "disconnected";
    const phones = connected ? this.devices.map((device) => str(device.name) ?? "phone") : [];
    return {
      connected,
      instanceId: "mock-gateway-instance-1",
      advertisedAddress: "192.168.1.24:17879",
      listenAddress: "192.168.1.24:17879",
      loopbackOnly: false,
      attachedDevices: phones,
      connectedDevices: phones,
      pairedDevices: this.devices.length,
    };
  }

  /** The pairing challenge as the engine's offer: the rows are drawn, the payload is not scannable in a mock. */
  private remoteOffer(): JsonObject | null {
    const stored = obj(this.offer);
    if (!stored) return null;
    const expiresAt = num(stored.expiresAt) ?? 0;
    if (expiresAt <= Date.now()) return null;
    const offer: JsonObject = {
      qrPayload: str(stored.qrPayload) ?? "",
      qrRows: mockQrRows(),
      code: str(stored.code) ?? "",
      address: str(stored.address) ?? "",
      alternates: arr(stored.alternates),
      expiresInSecs: Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
      loopbackOnly: stored.loopbackOnly === true,
      gatewayId: str(stored.gatewayId) ?? "",
      instanceId: str(stored.instanceId) ?? "mock-instance",
      challenge: num(stored.challenge) ?? 0,
    };
    const lockedFor = num(stored.lockedForSecs);
    if (lockedFor !== undefined) offer.lockedForSecs = lockedFor;
    return offer;
  }

  /** The machine's answer: the switch, the gateway, the open challenge and the paired devices. */
  private remoteHost(): JsonObject {
    const stored = obj(this.offer);
    const expiresAt = num(stored?.expiresAt) ?? 0;
    const offer = this.remoteOffer();
    const host: JsonObject = {
      available: true,
      enabled: this.enabled,
      shared: false,
      pairingPending: this.pairingDue,
      pairingExpired: stored !== undefined && expiresAt <= Date.now(),
      pairingError: this.pairingError,
      notShared: this.refused.size,
      pairedDevices: this.devices.length,
      refusedConnections: this.refusedConnections,
      // The machine's answer says which paired devices are connected; the mock's gateway has them all.
      devices: this.devices.map((device) => {
        const connected = this.gateway !== null && this.options.remote !== "disconnected";
        return {
          ...device,
          connected,
          // The gateway classifies the address each device dialled; the mock's phones are on the LAN.
          ...(connected
            ? { routes: [{ path: "lan", localAddress: "192.168.1.24:17879", encrypted: false }] }
            : {}),
        };
      }),
      ...this.connectRequestsJson(),
    };
    if (this.gateway) {
      const gateway: JsonObject = {
        ...this.gateway,
        instanceId: "mock-instance",
        pairedDevices: this.devices.length,
        pairingOpen: offer !== null,
        sessions: this.shared.size,
      };
      const machineOffer = this.machineOffer;
      gateway.machineOffer = {
        open:
          machineOffer && machineOffer.expiresAt > Date.now()
            ? {
                serial: machineOffer.serial,
                expiresInSecs: Math.ceil((machineOffer.expiresAt - Date.now()) / 1000),
                attemptsLeft: 5,
              }
            : null,
        lastEnded: null,
      };
      if (offer) {
        gateway.pairing = {
          expiresInSecs: num(offer.expiresInSecs) ?? 0,
          attemptsLeft: num(stored?.attemptsLeft) ?? 5,
          challenge: num(offer.challenge) ?? 0,
        };
      }
      host.gateway = gateway;
    }
    return host;
  }

  /**
   * The answer `_rustcode/remote` gives: with no session, the machine's; with
   * one it shares, that thread's; with one it does not, the machine's plus the
   * thread and why the host holds it back (`notShared`), as the engine does.
   */
  private remoteStatus(sessionId: string, host: MockRemoteHost): Json {
    const shared = sessionId !== "" && this.shared.has(sessionId);
    if (!shared) {
      const status = this.remoteHost();
      if (!sessionId) return status;
      const held: JsonObject = { ...status, sessionId };
      const reason = this.refused.get(sessionId);
      if (reason !== undefined) held.notShared = reason;
      return held as Json;
    }
    const stored = obj(this.offer);
    const expiresAt = num(stored?.expiresAt) ?? 0;
    const share: JsonObject = {
      available: true,
      enabled: this.enabled,
      shared: true,
      sessionId,
      target: host.thread(sessionId).harness,
      registrationEpoch: 1,
      offer: this.remoteOffer(),
      pairingPending: this.pairingDue,
      pairingExpired: stored !== undefined && expiresAt <= Date.now(),
      pairedDevices: this.devices.length,
      devices: this.devices,
    };
    if (this.gateway) share.gateway = this.remoteGateway();
    if (this.pairingError) share.pairingError = this.pairingError;
    return share as Json;
  }

  /** A fresh pairing challenge: the QR payload carries the credential, the code is typed by hand. */
  private issueRemoteOffer() {
    const address = "192.168.1.24:17879";
    const alternates = ["100.90.16.237:17879"];
    this.gateway = this.remoteGateway();
    this.offer = {
      qrPayload: JSON.stringify({
        protocol_version: 1,
        address,
        gateway_id: "9f2c1d0b4a6e8c7d5b3a1908f7e6d5c4",
        credential: "jH8sK2mQ9xT4vLpR6nB1yC3fW7gZ0aE5uI2oP8sD4qX",
        host_name: "Mock MacBook Pro",
        alternates,
      }),
      code: "4927-3318",
      address,
      alternates,
      expiresAt: Date.now() + (this.options.remote === "expired" ? -1_000 : 120_000),
      loopbackOnly: false,
      gatewayId: "9f2c1d0b4a6e8c7d5b3a1908f7e6d5c4",
      challenge: 17,
      attemptsLeft: 5,
    };
    this.pairingDue = false;
    this.pairingError = null;
  }

  async handle(method: string, params: JsonObject, host: MockRemoteHost): Promise<Json> {
    switch (method) {
      case "_rustcode/remote/access":
        return setMockAccess(this.devices, params);
      case "_rustcode/remote": {
        const sessionId = str(params.sessionId) ?? "";
        return this.remoteStatus(sessionId, host);
      }
      case "_rustcode/remote/start": {
        const sessionId = str(params.sessionId) ?? "";
        // Settings' switch names no thread: remote access is on for the
        // machine and every open thread is shared. A thread's own start
        // shares that thread, as the engine's auto-share pass does.
        await host.sleep(host.delay * 2);
        if (!sessionId) {
          this.enabled = true;
          this.gateway = this.remoteGateway();
          for (const open of host.threads()) this.shared.add(open.id);
          this.refused.clear();
          if (params.pair === true) this.issueRemoteOffer();
          return this.remoteStatus("", host);
        }
        const thread = host.thread(sessionId);
        this.enabled = true;
        this.gateway = this.remoteGateway();
        this.shared.add(thread.id);
        if (params.pair === true) this.issueRemoteOffer();
        return this.remoteStatus(thread.id, host);
      }
      case "_rustcode/remote/pair": {
        const sessionId = str(params.sessionId) ?? "";
        // A challenge is the gateway's, so a thread the app does not share
        // still pairs the machine (acp/remote.rs › `pair`).
        await host.sleep(host.delay * 2);
        this.enabled = true;
        if (!this.gateway) this.gateway = this.remoteGateway();
        this.issueRemoteOffer();
        return { ...obj(this.remoteStatus(sessionId, host)), offer: this.remoteOffer() } as Json;
      }
      case "_rustcode/remote/connect_code": {
        await host.sleep(host.delay * 2);
        if (params.cancel === true) {
          const wasOpen = this.machineOffer !== null;
          this.machineOffer = null;
          return { ...this.remoteHost(), connectCodeCancelled: wasOpen };
        }
        // A connect code lives beside the QR challenge; creating one replaces only the last code.
        this.enabled = true;
        if (!this.gateway) this.gateway = this.remoteGateway();
        this.machineSerial += 1;
        this.machineOffer = { serial: this.machineSerial, expiresAt: Date.now() + 600_000 };
        return {
          ...this.remoteHost(),
          connectCode: {
            code: "K7MQ-29XH-TP4W-NRD6",
            link: "rustcode://connect/eyJ2IjoxLCJnYXRld2F5X2lkIjoiOWYyYzFkMGI0YTZlOGM3ZCIsImhvc3RfbmFtZSI6Ik1vY2sgTWFjQm9vayBQcm8iLCJyb3V0ZXMiOlt7ImFkZHJlc3MiOiIxMDAuOTAuMTYuMjM3OjE3ODc5Iiwia2luZCI6Im92ZXJsYXkifV0sImNyZWRlbnRpYWwiOiJtb2NrIn0",
            address: "100.90.16.237:17879",
            addressInCode: true,
            gatewayId: "9f2c1d0b4a6e8c7d5b3a1908f7e6d5c4",
            instanceId: "mock-instance",
            hostName: "Mock MacBook Pro",
            routes: [{ address: "100.90.16.237:17879", kind: "overlay", provider: "netbird" }],
            loopbackOnly: false,
            expiresInSecs: 600,
            serial: this.machineSerial,
          },
        };
      }
      case "_rustcode/remote/answer": {
        const id = str(params.id) ?? "";
        const accept = params.accept === true;
        await host.sleep(host.delay * 2);
        const request = this.connect.find((entry) => entry.id === id);
        if (!request)
          return { ...this.remoteHost(), connectError: "that connection request is no longer open" };
        if (!accept) {
          this.endConnect(id, "denied");
          return {
            ...this.remoteHost(),
            connectAnswer: { id, deviceName: request.deviceName, accepted: false },
          };
        }
        if (request.state !== "pending")
          return { ...this.remoteHost(), connectError: "that connection request was already accepted" };
        // One challenge at a time: the code replaces the QR code's and any other accepted request's.
        for (const other of this.connect.filter((entry) => entry.state === "approved"))
          this.endConnect(other.id, "replaced");
        this.offer = null;
        request.state = "approved";
        request.expiresAt = Date.now() + 120_000;
        // In the browser the phone types the code a few seconds later; tests enter it themselves.
        if (host.delay > 0) setTimeout(() => this.enterConnectCode(), 6_000);
        return {
          ...this.remoteHost(),
          connectAnswer: {
            id,
            deviceName: request.deviceName,
            instanceId: "mock-gateway-instance-1",
            accepted: true,
            code: "4821-9034",
            expiresInSecs: 120,
          },
        };
      }
      case "_rustcode/remote/revoke": {
        const deviceId = str(params.deviceId) ?? "";
        await host.sleep(host.delay * 2);
        const device = this.devices.find((entry) => entry.id === deviceId);
        if (!device) return { ...this.remoteHost(), revokeError: `no paired device matches ${deviceId}` };
        this.devices = this.devices.filter((entry) => entry !== device);
        return {
          ...this.remoteHost(),
          revoked: { deviceId: str(device.id) ?? deviceId, deviceName: str(device.name) ?? deviceId },
        };
      }
      // Test and mock-window hooks: a phone asks to connect, or enters the code it was shown.
      case "_mock/remote/askToConnect":
        return {
          id: this.askToConnect(
            str(params.deviceName) ?? "Lars's iPhone",
            str(params.platform) ?? "ios",
            str(params.remoteAddr) ?? "192.168.1.42",
            str(params.deviceKind) ?? "phone",
          ),
        };
      case "_mock/remote/enterCode":
        return { paired: this.enterConnectCode() };
      case "_rustcode/remote/stop": {
        const sessionId = str(params.sessionId) ?? "";
        await host.sleep(host.delay * 2);
        this.enabled = false;
        this.shared.clear();
        this.gateway = null;
        this.offer = null;
        this.pairingDue = false;
        this.pairingError = null;
        this.refused.clear();
        // The gateway is gone, and with it every phone waiting on it.
        this.connect = [];
        return this.remoteStatus(sessionId, host);
      }
      default:
        throw Object.assign(new Error("Method not found"), { code: -32601 });
    }
  }
}
