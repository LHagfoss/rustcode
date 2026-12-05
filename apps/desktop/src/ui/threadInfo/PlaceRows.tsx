import { Popover } from "radix-ui";
import type { ReactElement } from "react";
import { useHoverTip } from "../../lib/hover";
import { openPath } from "../../lib/native";
import { appPlatform, fileManagerName } from "../../lib/platform";
import { useMachines } from "../../state/machines";
import { useApp } from "../../state/store";
import type { CardTriggerProps } from "../cardPopover";
import { threadMachine } from "../composerFooterLayout";
import { Laptop } from "../icons";
import { DeviceGlyphIcon } from "../MachineGlyph";
import { MachineSelector } from "../MachineSelector";
import { MachineStatsCard, MachineStatsPopover } from "../MachineStatsCard";
import { ProjectMark } from "../ProjectMark";
import { ProjectPicker } from "../ProjectPicker";
import { surfaceCollisionPadding, TipAnchor } from "../primitives";
import { Property } from "../ThreadDetails";
import type { ThreadInfo } from "./useThreadInfo";

/** `Property` hands its value over as a plain element; the card popovers ask for their trigger type. */
const asTrigger = (body: ReactElement) => body as ReactElement<CardTriggerProps & Record<string, unknown>>;

/**
 * Where the thread runs. Hovering shows the machine's live stats; pressing moves the thread to
 * another paired machine (the composer's old Run on menu), or, with none paired, opens the stats.
 */
export function MachineProperty({ info }: { info: ThreadInfo }) {
  const thread = useApp((s) => s.threads[info.id]);
  const machines = useMachines((s) => s.machines);
  const paired = machines.length > 0;
  const there = threadMachine(info.host, machines);
  const tip = useHoverTip("card");
  const row = (
    <Property
      label="Machine"
      wrap={(body) =>
        paired && thread ? (
          <MachineSelector thread={thread} trigger={asTrigger(body)} side="bottom" noTooltip />
        ) : (
          <MachineStatsPopover host={info.host} name={info.machineLabel} trigger={body} />
        )
      }
    >
      {there ? (
        <span className="relative flex shrink-0">
          <DeviceGlyphIcon glyph={there.glyph} tint={there.tint} size={14} />
          {there.away && (
            <span className="-right-0.5 -top-0.5 absolute size-1.5 rounded-full bg-warning ring-2 ring-[var(--rc-bg)]" />
          )}
        </span>
      ) : (
        <Laptop size={14} className="shrink-0 text-fg-muted" />
      )}
      <span className="truncate">{there?.name ?? info.machineLabel}</span>
    </Property>
  );
  if (!paired) return row;
  const anchor = tip.open ? tip.triggerRef.current : null;
  return (
    <>
      <div {...tip.triggerProps}>{row}</div>
      {anchor?.isConnected && (
        <Popover.Root open modal={false}>
          <Popover.Anchor asChild>
            <TipAnchor el={anchor} />
          </Popover.Anchor>
          <Popover.Portal>
            <Popover.Content
              side="left"
              align="start"
              sideOffset={8}
              collisionPadding={surfaceCollisionPadding}
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              aria-label={`${info.machineLabel} live stats`}
              className="elevated z-[60] w-[300px] p-4 outline-none"
              {...tip.contentProps}
            >
              <MachineStatsCard host={info.host} name={info.machineLabel} />
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
    </>
  );
}

/**
 * The thread's project. Pressing opens the project picker: open the folder in the file manager,
 * an editor or a terminal, or move the thread to another project.
 */
export function ProjectProperty({ info }: { info: ThreadInfo }) {
  const thread = useApp((s) => s.threads[info.id]);
  const local = !info.host;
  const body = (
    <>
      <ProjectMark name={info.project} />
      <span className="truncate">{info.project}</span>
    </>
  );
  if (!thread) {
    return (
      <Property
        label="Project"
        onClick={local ? () => openPath(info.cwd) : undefined}
        tip={local ? `Open in ${fileManagerName(appPlatform())}` : undefined}
      >
        {body}
      </Property>
    );
  }
  return (
    <Property
      label="Project"
      wrap={(trigger) => (
        <ProjectPicker
          thread={thread}
          cwd={thread.cwd}
          host={info.host}
          trigger={asTrigger(trigger)}
          side="bottom"
        />
      )}
    >
      {body}
    </Property>
  );
}
