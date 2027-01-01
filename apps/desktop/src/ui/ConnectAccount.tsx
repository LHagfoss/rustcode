import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "../acp/isTauri";
import { openExternal } from "../lib/native";
import { activeTransport, shellCallWithin } from "../lib/shell";
import { connectWithCode } from "../state/machineConnect";
import { selfName, useMachines } from "../state/machines";
import { refreshRemote } from "../state/remoteAccess";
import { askConfirm, errorText } from "../state/store";
import { CopyButton } from "./CopyButton";
import { Action, Chip, fieldClass, Group, Row } from "./settingsKit";

interface Host {
  gateway_id: string;
  name: string;
  online: boolean;
}

interface Roster {
  login: string | null;
  local_gateway_id: string | null;
  machines: Host[];
}

interface Challenge {
  user_code: string;
  interval: number;
  expires_in: number;
}

function call<T>(action: string, value?: string) {
  return shellCallWithin<T>(95000, "connect_account", { action, value });
}

export function supportsConnectAccount() {
  return isTauri() || activeTransport()?.name === "mock";
}

export function ConnectAccount({ discovery = false }: { discovery?: boolean }) {
  if (!supportsConnectAccount()) return null;
  return <AccountPanel discovery={discovery} />;
}

function AccountPanel({ discovery }: { discovery: boolean }) {
  const [roster, setRoster] = useState<Roster>();
  const [challenge, setChallenge] = useState<Challenge>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [target, setTarget] = useState<string>();
  const [link, setLink] = useState("");
  const [pairError, setPairError] = useState("");
  const connecting = useMachines((s) => s.connect.status === "running");
  const selectHost = (id?: string) => {
    setTarget(id);
    setLink("");
    setPairError("");
  };
  const pair = async (id: string) => {
    setPairError("");
    if (await connectWithCode(link, undefined, id)) selectHost();
    else {
      const result = useMachines.getState().connect;
      if (result.status === "failed") setPairError(result.error);
    }
  };
  const [name, setName] = useState(selfName);
  const machines = useMachines((s) => s.machines);
  const generation = useRef(0);

  const run = useCallback(async (action: string, value?: string) => {
    const current = ++generation.current;
    setBusy(true);
    setError("");
    try {
      if (action === "start") {
        const code = await call<Challenge>(action);
        if (!code.user_code || !code.expires_in) throw new Error("No sign-in code was issued. Try again.");
        if (current === generation.current) setChallenge(code);
      } else {
        const data = await call<Roster>(action, value);
        if (current !== generation.current) return;
        setRoster(action === "logout" ? { login: null, local_gateway_id: null, machines: [] } : data);
        if (action === "publish" || action === "unpublish") void refreshRemote();
      }
    } catch (e) {
      if (current === generation.current) {
        if (action === "logout") setRoster({ login: null, local_gateway_id: null, machines: [] });
        setError(errorText(e));
      }
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void run("status");
    return () => {
      generation.current++;
    };
  }, [run]);

  useEffect(() => {
    if (!challenge) return;
    let cancelled = false;
    const until = Date.now() + challenge.expires_in * 1000;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(seconds: number) {
      timer = setTimeout(
        async () => {
          try {
            if (Date.now() >= until) throw new Error("The code expired. Sign in again for a new code.");
            const reply = await call<{ login?: string; pending?: boolean; interval?: number }>(
              "poll",
              challenge?.user_code,
            );
            if (cancelled) return;
            if (reply.pending) return schedule(reply.interval || seconds);
            if (!reply.login) throw new Error("GitHub did not confirm the sign-in.");
            setChallenge(undefined);
            void run("status");
          } catch (e) {
            if (cancelled) return;
            setError(errorText(e));
            setChallenge(undefined);
          }
        },
        Math.max(5, seconds || 5) * 1000,
      );
    }
    schedule(challenge.interval);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [challenge, run]);

  const local = roster?.machines.find((m) => m.gateway_id === roster.local_gateway_id);
  const unpublish = (host: Host) =>
    askConfirm({
      title: `Remove ${host.name} from Connect?`,
      message: "Connections through Connect will end. Direct pairings and other routes stay available.",
      destructive: true,
      action: "Remove from Connect",
      run: () => void run("unpublish", host.gateway_id),
    });
  return (
    <Group
      title="RustCode Connect"
      action={
        roster?.login ? (
          <Action quiet disabled={busy} onClick={() => void run("status")}>
            Refresh
          </Action>
        ) : undefined
      }
    >
      {error && (
        <Row title="Connect needs attention" subtitle={<span role="alert">{error}</span>}>
          <Action disabled={busy} onClick={() => void run("status")}>
            Retry
          </Action>
        </Row>
      )}
      {error && !roster && !busy && (
        <Row
          title="Reset the sign-in on this computer"
          subtitle="Direct pairings and published hosts stay available."
        >
          <Action onClick={() => void run("logout")}>Sign out</Action>
        </Row>
      )}
      {!roster && busy && <Row title="Checking Connect…" />}
      {challenge ? (
        <Row title="Enter this code on GitHub" subtitle="Only approve a sign-in you started here." stacked>
          <span className="selectable font-mono text-title">{challenge.user_code}</span>
          <CopyButton text={challenge.user_code} label="Copy code" />
          <Action prominent onClick={() => openExternal("https://github.com/login/device")}>
            Open GitHub
          </Action>
          <Action quiet onClick={() => setChallenge(undefined)}>
            Cancel
          </Action>
        </Row>
      ) : roster && !roster.login ? (
        <Row
          title="Use your machines from anywhere"
          subtitle="Find computers on your account. You choose which ones to share and pair."
        >
          <Action disabled={busy} onClick={() => void run("start")}>
            Sign in with GitHub
          </Action>
        </Row>
      ) : null}
      {roster?.login && (
        <>
          <Row
            title={`Signed in as ${roster.login}`}
            subtitle="Signing out here keeps published machines and their pairings."
          >
            <Action
              quiet
              disabled={busy}
              onClick={() => {
                selectHost();
                void run("logout");
              }}
            >
              Sign out
            </Action>
          </Row>
          {discovery && !roster.machines.some((m) => m !== local) && (
            <Row
              title="No other machines yet"
              subtitle="Enable Connect under Remote access on your other computer."
            />
          )}
          {!discovery && !local && (
            <Row
              title="Publish this computer"
              subtitle="Give it a name other devices on your account will recognize."
              stacked
            >
              <input
                aria-label="Connect machine name"
                className={fieldClass}
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
              <Action
                prominent
                disabled={busy || !name.trim()}
                onClick={() =>
                  askConfirm({
                    title: `Publish ${name.trim()} to Connect?`,
                    message:
                      "This starts remote access and registers the computer’s name, gateway ID and public key with RustCode Connect. Paired devices can reach it over the internet. New devices still need a private invitation.",
                    action: "Enable Connect",
                    run: () => void run("publish", name.trim()),
                  })
                }
              >
                Enable Connect
              </Action>
            </Row>
          )}
          {roster.machines.map((host) => {
            const paired = machines.find((m) => m.id === host.gateway_id);
            const here = host === local;
            if (here && discovery) return null;
            return (
              <Row
                key={host.gateway_id}
                title={host.name}
                subtitle={
                  here
                    ? "This computer"
                    : paired
                      ? "Paired with this computer"
                      : "Paste a private invitation link from this machine to pair."
                }
                stacked={target === host.gateway_id}
                status={
                  target === host.gateway_id && pairError ? <span role="alert">{pairError}</span> : undefined
                }
                badge={
                  <Chip tone={host.online ? "ok" : undefined}>{host.online ? "Online" : "Offline"}</Chip>
                }
              >
                {!here &&
                  !paired &&
                  (target === host.gateway_id ? (
                    <>
                      <input
                        type="password"
                        autoComplete="off"
                        className={fieldClass}
                        placeholder="rustcode://connect/…"
                        aria-label="Private invitation link"
                        value={link}
                        onChange={(e) => setLink(e.target.value)}
                      />
                      <Action
                        prominent
                        disabled={busy || connecting || !link.trim()}
                        onClick={() => void pair(host.gateway_id)}
                      >
                        Pair one way
                      </Action>
                      <Action quiet disabled={connecting} onClick={() => selectHost()}>
                        Cancel
                      </Action>
                    </>
                  ) : (
                    <Action disabled={busy || connecting} onClick={() => selectHost(host.gateway_id)}>
                      Pair
                    </Action>
                  ))}
                {!discovery && (
                  <Action
                    quiet
                    disabled={busy || connecting}
                    aria-label={`Remove ${host.name} from Connect`}
                    onClick={() => unpublish(host)}
                  >
                    Remove
                  </Action>
                )}
              </Row>
            );
          })}
        </>
      )}
    </Group>
  );
}
