import { openExternal } from "../lib/native";
import { toast, useApp } from "../state/store";
import {
  busyThreads,
  installNow,
  installNowLabel,
  installProgress,
  isPrerelease,
  offersUpdate,
  requestUpdate,
  skipBeta,
  updateHint,
  useUpdates,
  waitingReason,
} from "../state/updates";
import { ArrowUpCircle } from "./icons";
import { cx, Spinner } from "./primitives";

/** The update row at the foot of the sidebar: shown only when a newer release is out. */
export function UpdateRow() {
  const info = useUpdates((s) => s.info);
  const channel = useUpdates((s) => s.channel);
  const installState = useUpdates((s) => s.install);
  const installing = installState.phase === "installing";
  const progress = installState.phase === "installing" ? installState.progress : null;
  const installError = installState.phase === "failed" ? installState.error : null;
  const waiting = installState.phase === "waiting";
  const busy = useApp((s) => (waiting ? waitingReason(busyThreads(s.threads)) : null));
  const resume = useApp((s) => s.resumeAfterRestart);
  if (!info?.latest || info.development || !offersUpdate(info, channel)) return null;
  const beta = isPrerelease(info.latest);
  const { fraction, step } = installProgress(progress);
  const skip = () => {
    const version = skipBeta();
    if (version) toast(`Skipped ${version}. The next beta shows here.`);
  };
  return (
    <div className="shrink-0 px-2 pb-2">
      <button
        type="button"
        disabled={installing}
        onClick={() =>
          void requestUpdate().then(
            (error) =>
              error &&
              toast(`The update did not install: ${error}`, "error", {
                action: { label: "Release page", run: () => info.page && openExternal(info.page) },
              }),
          )
        }
        className="flex w-full items-center gap-2 rounded-md bg-accent/12 px-2 py-2 text-left text-callout hover:bg-accent/18 disabled:opacity-70"
      >
        {installing ? <Spinner size={13} /> : <ArrowUpCircle size={16} className="shrink-0 text-accent" />}
        <span className="min-w-0 flex-1">
          <span className="block font-medium">
            {installing
              ? `Updating to ${info.latest}…`
              : installError
                ? `Retry update to ${info.latest}`
                : `Update to ${info.latest}`}
          </span>
          {installing && (
            <span
              role="progressbar"
              aria-label="Update progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={fraction === undefined ? undefined : Math.round(fraction * 100)}
              className="my-1 block h-[4px] overflow-hidden rounded-full bg-fill-strong"
            >
              <span
                className={cx(
                  "block h-full rounded-full bg-accent transition-[width] duration-200 ease-snappy",
                  fraction === undefined && "w-1/3 animate-pulse",
                )}
                style={fraction === undefined ? undefined : { width: `max(4px, ${fraction * 100}%)` }}
              />
            </span>
          )}
          <span
            className={cx(
              "block text-caption tabular",
              installError && !installing ? "text-warning" : "text-fg-muted",
            )}
          >
            {installing
              ? step
              : installError
                ? `Did not install: ${installError}`
                : waiting
                  ? `${busy}, then reopens`
                  : `${beta ? "Beta · " : ""}${updateHint(info)}`}
          </span>
        </span>
      </button>
      {waiting && (
        <button
          type="button"
          onClick={() =>
            void installNow().then(
              (error) =>
                error &&
                toast(`The update did not install: ${error}`, "error", {
                  action: { label: "Release page", run: () => info.page && openExternal(info.page) },
                }),
            )
          }
          className="mt-1 w-full rounded-chip px-2 py-1 text-left text-caption text-fg-muted hover:text-fg"
        >
          {installNowLabel(resume)}
        </button>
      )}
      {beta && !installing && (
        <button
          type="button"
          onClick={skip}
          className="mt-1 w-full rounded-chip px-2 py-1 text-left text-caption text-fg-muted hover:text-fg"
        >
          Skip this beta
        </button>
      )}
    </div>
  );
}
