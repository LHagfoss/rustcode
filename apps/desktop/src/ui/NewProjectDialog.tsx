import { Dialog } from "radix-ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { isTauri } from "../acp/transport";
import { displayPath } from "../acp/types";
import { pickFolder } from "../lib/native";
import { opError, opRunning, useOp } from "../lib/op";
import { browseFolders, childPath, folderNameProblem } from "../state/machineFolders";
import { machineName, selfName, useMachines } from "../state/machines";
import {
  closeNewProject,
  createAndOpenProject,
  defaultProjectParent,
  locationProblem,
  type NewProjectRequest,
  rememberedProjectParent,
  resolveParentInput,
  useNewProjectDialog,
} from "../state/newProject";
import { registeredProjects } from "../state/projectBook";
import { useApp } from "../state/store";
import { LOCAL_HOST } from "../state/threadKeys";
import { Folder, FolderGit2, FolderOpen, X } from "./icons";
import { MachineFolderBrowser } from "./MachineFolderBrowser";
import { inputClass, noTextHelpers, Pill, Spinner, Switch } from "./primitives";
import { Select } from "./Select";

/** Mounts the New project dialog whenever an entry point opens it. */
export function NewProjectDialogHost() {
  const request = useNewProjectDialog((s) => s.request);
  const nonce = useNewProjectDialog((s) => s.nonce);
  if (!request) return null;
  return <NewProjectDialog key={nonce} request={request} />;
}

function initialParentFor(host: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const s = useApp.getState();
  const selected = s.selectedId ? s.threads[s.selectedId] : undefined;
  const activeCwd =
    selected && (s.sessions.find((x) => x.id === selected.id)?.host ?? LOCAL_HOST) === host
      ? selected.cwd
      : s.newThreadHost === host
        ? s.projectCwd
        : undefined;
  return defaultProjectParent({
    host,
    currentCwd: activeCwd,
    defaultCwd: s.defaultCwd,
    sessions: s.sessions,
    registeredPaths: host === LOCAL_HOST ? registeredProjects().map((entry) => entry.path) : [],
    remembered: rememberedProjectParent(host),
  });
}

function NewProjectDialog({ request }: { request: NewProjectRequest }) {
  const nameId = useId();
  const locationId = useId();
  const machines = useMachines((s) => s.machines);
  const connectedHosts = useApp((s) => s.connectedHosts);
  const machineNames = useApp((s) => s.machineNames);
  const [host, setHost] = useState(request.host);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const locations = useRef(new Map<string, string>());
  const [location, setLocation] = useState(() => initialParentFor(request.host, request.parent));
  const [home, setHome] = useState<string | null>(null);
  const [loadingHome, setLoadingHome] = useState(false);
  const [initGit, setInitGit] = useState(true);
  const [submitted, setSubmitted] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [createOp, runCreate, resetCreate] = useOp<{ path: string }>();
  const creating = opRunning(createOp);
  const error = opError(createOp) ?? "";

  const targetMachineName = useMemo(() => {
    if (!host) return "";
    const found = machines.find((m) => m.id === host);
    return found ? machineName(found) : (machineNames[host] ?? "that computer");
  }, [host, machines, machineNames]);

  const machineOptions = useMemo(() => {
    const localLabel = selfName() || "This computer";
    return [
      { value: LOCAL_HOST, label: localLabel },
      ...machines.map((m) => ({
        value: m.id,
        label: machineName(m),
        disabled: m.state !== "connected" && !connectedHosts.includes(m.id),
      })),
    ];
  }, [machines, connectedHosts]);

  const showMachinePicker = machines.length > 0 || host !== LOCAL_HOST;
  const targetOffline =
    host !== LOCAL_HOST &&
    !connectedHosts.includes(host) &&
    machines.find((m) => m.id === host)?.state !== "connected";

  useEffect(() => {
    let active = true;
    setHome(null);
    if (targetOffline) {
      setLoadingHome(false);
      return () => {
        active = false;
      };
    }
    setLoadingHome(true);
    void browseFolders(host, targetMachineName)
      .then((listing) => {
        if (!active) return;
        const discovered = listing.home ?? listing.path ?? null;
        setHome(discovered);
        setLocation((prev) => (prev.trim() ? prev : (discovered ?? "")));
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingHome(false);
      });
    return () => {
      active = false;
    };
  }, [host, targetMachineName, targetOffline]);

  const resolvedParent = resolveParentInput(location, home);
  const nameError = folderNameProblem(name);
  const locError = locationProblem(location, home);
  const previewPath = resolvedParent && !locError && !nameError ? childPath(resolvedParent, name) : null;
  const canSubmit = !nameError && !locError && !creating && !targetOffline;
  const useNativePicker = host === LOCAL_HOST && isTauri();

  const onMachineChange = (nextHost: string) => {
    locations.current.set(host, location);
    setHost(nextHost);
    resetCreate();
    setLocation(locations.current.get(nextHost) ?? initialParentFor(nextHost));
  };

  const onChooseLocation = () => {
    resetCreate();
    if (useNativePicker) {
      void pickFolder(resolvedParent || undefined).then((picked) => {
        if (picked) setLocation(picked);
      });
      return;
    }
    setBrowsing(true);
  };

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!canSubmit) return;
    const outcome = await runCreate(() =>
      createAndOpenProject({
        host,
        machine: targetMachineName,
        parent: resolvedParent,
        name: name.trim(),
        initGit,
      }),
    );
    if (outcome.status === "done") closeNewProject();
  };

  return (
    <>
      <Dialog.Root
        open
        onOpenChange={(open) => {
          if (!open && !creating) closeNewProject();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
          <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center">
            <Dialog.Content
              aria-describedby="new-project-description"
              className="elevated pointer-events-auto flex w-[min(460px,calc(100vw-48px))] flex-col gap-4 p-5"
            >
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <Dialog.Title className="font-semibold text-title3 text-fg">New project</Dialog.Title>
                  <Dialog.Description
                    id="new-project-description"
                    className="m-0 pt-1 text-callout text-fg-muted"
                  >
                    Create a new folder and start a thread in it.
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <Pill quiet size="sm" aria-label="Close" disabled={creating}>
                    <X size={13} />
                  </Pill>
                </Dialog.Close>
              </div>

              <form onSubmit={(event) => void onSubmit(event)} className="flex flex-col gap-3">
                {showMachinePicker && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium text-callout text-fg">Machine</span>
                    <Select
                      label="Machine"
                      value={host}
                      options={machineOptions}
                      onChange={onMachineChange}
                      disabled={creating}
                    />
                  </div>
                )}

                <div className="flex flex-col gap-1">
                  <label htmlFor={nameId} className="font-medium text-callout text-fg">
                    Project name
                  </label>
                  <input
                    id={nameId}
                    {...noTextHelpers}
                    autoFocus
                    placeholder="my-project"
                    value={name}
                    disabled={creating}
                    onChange={(event) => {
                      setName(event.target.value);
                      setNameTouched(true);
                      if (error) resetCreate();
                    }}
                    className={inputClass}
                  />
                  {(nameTouched || submitted) && nameError && (
                    <p className="text-caption text-fg-muted">{nameError}</p>
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  <label htmlFor={locationId} className="font-medium text-callout text-fg">
                    Location
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id={locationId}
                      {...noTextHelpers}
                      placeholder={loadingHome ? "Loading folder…" : "/path/to/projects"}
                      value={location}
                      disabled={creating}
                      onChange={(event) => {
                        setLocation(event.target.value);
                        if (error) resetCreate();
                      }}
                      className={`${inputClass} min-w-0 flex-1`}
                    />
                    <Pill
                      type="button"
                      onClick={onChooseLocation}
                      disabled={creating || targetOffline}
                      aria-label={host ? `Browse folders on ${targetMachineName}` : "Choose location"}
                    >
                      <FolderOpen size={13} /> {host ? "Browse…" : "Choose…"}
                    </Pill>
                  </div>
                  {submitted && locError && <p className="text-caption text-fg-muted">{locError}</p>}
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="min-w-0">
                    <div className="font-medium text-callout text-fg">Initialize Git repository</div>
                    <div className="text-caption text-fg-muted">Run git init in the new folder</div>
                  </div>
                  <Switch
                    label="Initialize Git repository"
                    checked={initGit}
                    onChange={setInitGit}
                    disabled={creating}
                  />
                </div>

                <div
                  data-testid="new-project-preview"
                  className="flex items-center gap-2 rounded-lg bg-surface px-3 py-2 text-caption text-fg-muted"
                >
                  {initGit ? (
                    <FolderGit2 size={14} className="shrink-0 text-fg-faint" />
                  ) : (
                    <Folder size={14} className="shrink-0 text-fg-faint" />
                  )}
                  <span className="min-w-0 flex-1 truncate" title={previewPath ?? resolvedParent}>
                    {previewPath
                      ? `Creates ${displayPath(previewPath)}${host ? ` on ${targetMachineName}` : ""}`
                      : resolvedParent && !locError
                        ? `Goes in ${displayPath(resolvedParent)}${host ? ` on ${targetMachineName}` : ""}`
                        : loadingHome
                          ? "Finding default folder…"
                          : "Choose a parent folder"}
                  </span>
                </div>

                {targetOffline && (
                  <p role="alert" className="text-callout text-danger">
                    {targetMachineName} is offline. Switch machine or reconnect it to create a project there.
                  </p>
                )}

                {error && (
                  <p role="alert" className="text-callout text-danger">
                    {error}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <Pill type="button" onClick={closeNewProject} disabled={creating}>
                    Cancel
                  </Pill>
                  <Pill type="submit" prominent disabled={!canSubmit}>
                    {creating ? <Spinner /> : null} Create project
                  </Pill>
                </div>
              </form>
            </Dialog.Content>
          </div>
        </Dialog.Portal>
      </Dialog.Root>
      {browsing && (
        <MachineFolderBrowser
          open={browsing}
          onOpenChange={setBrowsing}
          host={host}
          machine={targetMachineName}
          start={resolvedParent || undefined}
          action="Use Folder"
          allowCreate={false}
          onPick={(picked) => {
            setLocation(picked);
            if (error) resetCreate();
          }}
        />
      )}
    </>
  );
}
