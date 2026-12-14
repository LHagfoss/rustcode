import { useVirtualizer } from "@tanstack/react-virtual";
import { appPlatform } from "../lib/platform";
import { ComputerUseGroup } from "./ComputerUseGroup";
import { DesktopControlGroup } from "./DesktopControlGroup";
import { useVoiceSettings } from "./Dictation";
import { ProjectGenerators } from "./ProjectGenerators";
import { ProjectMemory } from "./ProjectMemory";
import { GeneralPage } from "./SettingsGeneral";
import { findSetting, focusSetting, LANDING_FRAMES, SettingsSubpages } from "./SettingsSubpages";
import { TextGeneration } from "./TextGeneration";
import { VoiceGroup } from "./VoiceGroup";

// Settings, a full panel inside the window: the shell stays mounted behind it,
// hidden and inert, so closing Settings shows the thread exactly where it was.
// A grouped nav on the left searches every row's title and keywords
// (settingsIndex.ts) and shows one page at a time beside it; picking a result
// opens its page and lights the row. After SettingsView.swift.
// Server-backed pages (Harnesses, Connections, Capabilities, Appearance's
// themes, Usage, Statistics) read and write through `_rustcode/*` requests.
// Diagnostics (DiagnosticsPage.tsx) asks the shell about the server itself.

import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { CHAT_WIDTH_LABEL, type ChatWidth } from "../lib/chatWidth";
import { isImeEvent } from "../lib/ime";
import { LINK_PREVIEWS_DEFAULT, linkPreviewsEnabled, setLinkPreviews } from "../lib/links";
import { NEXT_PROMPT_DEFAULT, nextPromptEnabled, setNextPrompt } from "../lib/nextPrompt";
import {
  onRichComposerChange,
  RICH_COMPOSER_DEFAULT,
  richComposerEnabled,
  setRichComposer,
} from "../lib/richText";
import { validateDefault } from "../state/harness";
import { runAllHarnessChecks, useHarnessChecks } from "../state/harnessChecks";
import {
  useLoadScopeSettings,
  useProjectScope,
  useScope,
  useScopedDefaultHarness,
  useSettingsSave,
} from "../state/settingsScope";
import {
  type NewThreadChoice,
  openSettingAt,
  openSettings,
  SETTINGS_DEFAULTS,
  type SettingsSection,
  setChatWidth,
  setShowNewThreadPrompts,
  setShowToolCalls,
  setSmartUi,
  settingLanded,
  useApp,
} from "../state/store";
import { ConfigIssueNotice } from "./ConfigIssueNotice";
import { AddHarnessPanel } from "./HarnessCatalog";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  Gauge,
  Settings as Gear,
  Globe,
  Info,
  Laptop,
  Layers,
  MessageSquare,
  Mic,
  Monitor,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Wrench,
  X,
} from "./icons";
import {
  Blocks,
  BookOpen,
  Brain,
  ChartColumn,
  Columns3,
  Keyboard,
  KeyRound,
  Network,
  Palette,
  Plug,
  Stethoscope,
} from "./iconsExtra";
import { HEADER_HEIGHT, SidebarCluster } from "./MainHeader";
import { RestartToApply } from "./RestartToApply";
import { AboutPage } from "./SettingsAbout";
import { AppearancePage } from "./SettingsAppearance";
import { ConnectionsPage } from "./SettingsConnections";
import { OrchestrationPage } from "./SettingsOrchestration";
import { useLightsInset } from "./Titlebar";
import { onTitleRowDoubleClick, windowControlsInset } from "./WindowControls";

const CapabilitiesPage = lazy(() => import("./Capabilities").then((m) => ({ default: m.CapabilitiesPage })));

const DiagnosticsPage = lazy(() => import("./DiagnosticsPage").then((m) => ({ default: m.DiagnosticsPage })));

import { DefaultsForm, HarnessList, useAutoDetect } from "./Harnesses";
import { HeaderButtonsSetting } from "./HeaderButtonsSetting";
import { MachineSettingsPage } from "./MachineSettingsPage";
import { MachinesPage } from "./MachinesPage";

const OutsideAgentsPage = lazy(() =>
  import("./OutsideAgentsPage").then((m) => ({ default: m.OutsideAgentsPage })),
);
const PermissionsPage = lazy(() => import("./PermissionsPage").then((m) => ({ default: m.PermissionsPage })));

import { cx, Kbd, MenuSearchField, noTextHelpers, Pill, Segments, Spinner, Switch } from "./primitives";
import { RemoteAccessPage } from "./RemoteAccessPage";
import { ScopedHarnessList } from "./ScopedHarnesses";
import { MixedChip, SettingsScopePill, SourceChip } from "./SettingsScope";
import { ShortcutsPage } from "./ShortcutSettings";

const StatisticsPage = lazy(() => import("./StatisticsPage").then((m) => ({ default: m.StatisticsPage })));

import { refreshServerService, useMachines } from "../state/machines";
import { useSettingsAttention } from "../state/settingsAttention";
import { type SettingsNavPage, SettingsSectionList } from "./SettingsSectionList";
import { type SettingEntry, searchSettings, settingTarget } from "./settingsIndex";
import {
  Action,
  Chip,
  Choice,
  Group,
  IconAction,
  Loading,
  Row,
  RowResets,
  SettingsHeaderActions,
  SettingsHeaderProvider,
  type SettingsPageMeta,
  useRowResets,
} from "./settingsKit";

const UsagePage = lazy(() => import("./UsagePage").then((m) => ({ default: m.UsagePage })));

type Page = SettingsNavPage;

/**
 * The nav, top to bottom: pages, then groups of pages under a heading. One
 * page shows at a time (Settings.tsx renders it), so a long list of settings
 * never lives in one scroll.
 */
const NAV: { heading?: string; pages: Page[] }[] = [
  {
    pages: [
      {
        id: "general",
        label: "General",
        description:
          "Manage your default project folder, thread recovery, notifications, and computer preferences.",
        icon: Gear,
      },
      {
        id: "chat",
        label: "Chat",
        description:
          "Configure chat layout, tool call visibility, Smart UI, link previews, and header actions.",
        icon: MessageSquare,
      },
      {
        id: "permissions",
        label: "Permissions",
        description: "Control sandbox defaults, command approvals, and what agents can run on their own.",
        icon: ShieldCheck,
      },
      {
        id: "appearance",
        label: "Appearance",
        description: "Customize themes, light or dark mode, typography, transparency, and backgrounds.",
        icon: Palette,
      },
      {
        id: "keyboard",
        label: "Keyboard",
        description: "View and rebind keyboard shortcuts for threads, navigation, and the composer.",
        icon: Keyboard,
      },
    ],
  },
  {
    // What runs a thread and what it can reach.
    heading: "Agents",
    pages: [
      {
        id: "agents",
        label: "Harnesses",
        description: "Manage accounts and choose defaults for new threads, text generation and memory.",
        icon: Layers,
      },
      {
        id: "orchestration",
        label: "Delegation",
        description:
          "Configure thread delegation, worker limits, workflow budgets, presets, and fallback rules.",
        icon: Network,
      },
      {
        id: "mcp",
        label: "MCP Servers",
        description: "Connect and manage Model Context Protocol servers available to your threads.",
        icon: Blocks,
      },
      {
        id: "skills",
        label: "Skills",
        description: "Browse, enable, and manage reusable instruction skills across your projects.",
        icon: BookOpen,
      },
      {
        id: "connections",
        label: "Connections",
        description: "Manage GitHub sign-ins, saved model accounts, and connected third-party apps.",
        icon: KeyRound,
      },
      {
        id: "voice",
        label: "Voice & computer use",
        description: "Configure voice dictation, browser automation tools, and desktop control.",
        icon: Mic,
      },
    ],
  },
  {
    // Other computers, phones and agents that work with this app.
    heading: "Devices & access",
    pages: [
      {
        id: "machines",
        label: "Machines",
        description: "Pair computers, check connection status, and sync settings across your machines.",
        icon: Laptop,
      },
      {
        id: "remote",
        label: "Remote access",
        description: "Pair phones and browsers to reach your threads and approvals from anywhere.",
        icon: Smartphone,
      },
      {
        id: "outside",
        label: "Outside agents",
        description: "Let external tools and editors connect to RustCode over ACP or MCP.",
        icon: Plug,
      },
    ],
  },
  {
    heading: "System",
    pages: [
      {
        id: "usage",
        label: "Usage",
        description: "Check remaining plan limits, reset times and projected usage.",
        icon: Gauge,
      },
      {
        id: "statistics",
        label: "Statistics",
        description: "Explore activity, token counts and reported costs over time.",
        icon: ChartColumn,
      },
      {
        id: "diagnostics",
        label: "Diagnostics",
        description: "Inspect server health, system checks, and thread logs for troubleshooting.",
        icon: Stethoscope,
      },
      {
        id: "about",
        label: "About",
        description: "Check your RustCode version, manage updates, and review system setup.",
        icon: Info,
      },
    ],
  },
];

const PAGES: Page[] = NAV.flatMap((group) => group.pages);

const pageLabel = (id: SettingsSection) => PAGES.find((p) => p.id === id)?.label ?? id;

// ---------------------------------------------------------------- pages

function ChatPage() {
  const smartUi = useApp((s) => s.smartUi);
  const smartUiPending = useApp((s) => s.smartUiPending);
  const chatWidth = useApp((s) => s.chatWidth);
  const showToolCalls = useApp((s) => s.showToolCalls);
  const showNewThreadPrompts = useApp((s) => s.showNewThreadPrompts);
  const headerButtons = useApp((s) => s.headerButtons);
  const [linkPreviews, setLinkPreviewsState] = useState(linkPreviewsEnabled);
  const [nextPrompt, setNextPromptState] = useState(nextPromptEnabled);
  const richComposer = useSyncExternalStore(onRichComposerChange, richComposerEnabled, richComposerEnabled);
  return (
    <SettingsSubpages
      title="Chat"
      pages={[
        {
          title: "Thread header buttons",
          description: "Choose which buttons appear in the thread header and reorder them.",
          icon: Columns3,
          summary: headerButtons.length === 0 ? "All hidden" : `${headerButtons.length} shown`,
          content: (
            <Group>
              <HeaderButtonsSetting />
            </Group>
          ),
        },
      ]}
    >
      <Group title="Display">
        <Row
          title="Chat width"
          reset={
            chatWidth !== SETTINGS_DEFAULTS.chatWidth
              ? () => setChatWidth(SETTINGS_DEFAULTS.chatWidth)
              : undefined
          }
          subtitle="How wide the transcript and composer grow on a large window."
        >
          <Choice<ChatWidth>
            label="Chat width"
            value={chatWidth}
            onChange={setChatWidth}
            options={[
              { value: "comfortable", label: CHAT_WIDTH_LABEL.comfortable },
              { value: "wide", label: CHAT_WIDTH_LABEL.wide },
              { value: "full", label: CHAT_WIDTH_LABEL.full },
            ]}
          />
        </Row>
        <Row
          title="Show tool calls"
          reset={showToolCalls ? undefined : () => setShowToolCalls(SETTINGS_DEFAULTS.showToolCalls)}
          subtitle="Show the commands, reads and edits a turn makes. Approvals and errors always show."
        >
          <Switch label="Show tool calls" checked={showToolCalls} onChange={setShowToolCalls} />
        </Row>
        <Row
          title="New-thread prompt suggestions"
          reset={
            showNewThreadPrompts
              ? undefined
              : () => setShowNewThreadPrompts(SETTINGS_DEFAULTS.showNewThreadPrompts)
          }
          subtitle="Show clickable starter prompts under the composer on empty new threads."
        >
          <Switch
            label="New-thread prompt suggestions"
            checked={showNewThreadPrompts}
            onChange={setShowNewThreadPrompts}
          />
        </Row>
      </Group>
      <Group title="Features">
        <Row
          title="Smart UI"
          reset={smartUi ? undefined : () => setSmartUi(SETTINGS_DEFAULTS.smartUi)}
          subtitle="Let replies include a small interactive view, sandboxed in the chat with no network."
        >
          <Switch label="Smart UI" checked={smartUi} onChange={setSmartUi} />
        </Row>
        {smartUiPending && <RestartToApply />}
        <Row
          title="Link previews"
          reset={
            linkPreviews
              ? undefined
              : () => {
                  setLinkPreviews(LINK_PREVIEWS_DEFAULT);
                  setLinkPreviewsState(LINK_PREVIEWS_DEFAULT);
                }
          }
          subtitle="Show links as chips with the page's title and icon, fetched without cookies."
        >
          <Switch
            label="Link previews"
            checked={linkPreviews}
            onChange={(v) => {
              setLinkPreviews(v);
              setLinkPreviewsState(v);
            }}
          />
        </Row>
        <Row
          title="Format messages as you type"
          reset={
            richComposer === RICH_COMPOSER_DEFAULT ? undefined : () => setRichComposer(RICH_COMPOSER_DEFAULT)
          }
          subtitle="The composer shows headings, lists, bold text and code formatted. Messages are sent as Markdown."
        >
          <Switch label="Format messages as you type" checked={richComposer} onChange={setRichComposer} />
        </Row>
        <Row
          title="Suggested next prompt"
          reset={
            nextPrompt === NEXT_PROMPT_DEFAULT
              ? undefined
              : () => {
                  setNextPrompt(NEXT_PROMPT_DEFAULT);
                  setNextPromptState(NEXT_PROMPT_DEFAULT);
                }
          }
          subtitle="The empty composer suggests a next step. Tab edits it, Esc dismisses it, and it never sends."
        >
          <Switch
            label="Suggested next prompt"
            checked={nextPrompt}
            onChange={(v) => {
              setNextPrompt(v);
              setNextPromptState(v);
            }}
          />
        </Row>
      </Group>
    </SettingsSubpages>
  );
}

function AgentsPage() {
  useLoadScopeSettings();
  const { scope, targets, writes } = useScope();
  const scoped = useScopedDefaultHarness();
  const snapshot = scoped.snapshot;
  const thisMachine = scope.mode === "this";
  const chosenProject = useProjectScope((state) => state.project);
  const [saved, setSaved] = useState(false);
  const [adding, setAdding] = useState(false);
  const [harnessQuery, setHarnessQuery] = useState("");

  const checking = useHarnessChecks((s) => Object.values(s.byHarness).some((e) => "running" in e));
  const checkingAll = useHarnessChecks((s) => s.all);
  // Installed, signed in, versions: detected again each time the page opens and the window is back.
  useAutoDetect();
  // An unsaved choice stays here while it is not valid yet (a harness that still lists models).
  const [choice, setChoice] = useState<NewThreadChoice | null>(null);
  if (!snapshot) return <Loading error={scoped.error} onRetry={scoped.reload} />;
  // The default saves as it changes: there is nothing to confirm, and the choice is easy to undo.
  const change = (next: NewThreadChoice) => {
    setSaved(false);
    setChoice(next);
    if (validateDefault(snapshot, next)) return;
    void scoped.set(next).then(
      () => {
        setChoice(null);
        setSaved(true);
      },
      () => undefined,
    );
  };
  const value = choice ?? scoped.value ?? snapshot.default;
  return (
    <>
      {thisMachine && (
        <SettingsHeaderActions>
          {checkingAll && (
            <span className="text-caption text-fg-muted tabular-nums">
              Checking {Math.min(checkingAll.done + 1, checkingAll.total)} of {checkingAll.total}…
            </span>
          )}
          <IconAction
            label="Refresh"
            tooltip="Check every harness again"
            onClick={() => void runAllHarnessChecks()}
            disabled={checking}
            aria-busy={checking}
          >
            {checking ? <Spinner size={14} /> : <RefreshCw size={14} />}
          </IconAction>
        </SettingsHeaderActions>
      )}
      <SettingsScopePill />
      <SettingsSubpages
        title="Harnesses"
        pages={
          thisMachine
            ? [
                {
                  title: "Text generation",
                  description: "Models for thread titles, summaries and commit drafts.",
                  icon: Sparkles,
                  content: <TextGeneration />,
                },
                ...(chosenProject
                  ? [
                      {
                        title: "Project generators",
                        description: `Text generators configured for ${chosenProject.name}.`,
                        icon: Wrench,
                        content: <ProjectGenerators project={chosenProject} />,
                      },
                    ]
                  : []),
                {
                  title: "Memory",
                  description: "Saved conventions and facts across your projects.",
                  icon: Brain,
                  content: <ProjectMemory project={chosenProject} />,
                },
              ]
            : []
        }
      >
        {snapshot.unsupported && (
          <p className="mb-4 rounded-lg bg-warning/10 px-3 py-2 text-callout">
            This server does not run other harnesses yet. Threads use the built-in harness; update RustCode to
            add more.
          </p>
        )}
        <div>
          <Group
            setting="Harnesses"
            title={
              thisMachine ? (
                <Segments<"manage" | "add">
                  label="Harnesses"
                  tabs={{ controls: "harness-panel" }}
                  value={adding ? "add" : "manage"}
                  onChange={(tab) => setAdding(tab === "add")}
                  options={[
                    { value: "manage", label: "Manage" },
                    { value: "add", label: "Add harness" },
                  ]}
                />
              ) : (
                "Harnesses"
              )
            }
            action={
              thisMachine && !adding && (snapshot.harnesses.length > 4 || harnessQuery) ? (
                <MenuSearchField
                  size="sm"
                  value={harnessQuery}
                  onChange={setHarnessQuery}
                  placeholder="Search"
                  label="Search harnesses"
                  onClear={harnessQuery ? () => setHarnessQuery("") : undefined}
                  className="w-32"
                />
              ) : undefined
            }
            footer={
              thisMachine
                ? adding
                  ? undefined
                  : "Select a harness to manage accounts and settings. Turn it off to hide it from the model picker."
                : "A switch here turns a harness on or off on every connected machine."
            }
          >
            {thisMachine ? (
              <div id="harness-panel" role="tabpanel" aria-label={adding ? "Add harness" : "Manage"}>
                <div hidden={!adding}>
                  <AddHarnessPanel
                    onClose={() => setAdding(false)}
                    onAdded={(name) => {
                      setHarnessQuery(name);
                      setAdding(false);
                    }}
                  />
                </div>
                <div hidden={adding}>
                  <HarnessList snapshot={snapshot} query={harnessQuery} />
                </div>
              </div>
            ) : (
              <ScopedHarnessList targets={targets} writes={writes} />
            )}
          </Group>
        </div>
        {!snapshot.unsupported && (
          <Group
            title="New threads start on"
            action={
              // Where the value comes from sits in the title row, beside the title it qualifies,
              // instead of crowding the top edge of the card.
              saved || scoped.project || scoped.mixed ? (
                <div className="flex items-center gap-2">
                  {scoped.project ? (
                    <SourceChip project={scoped.project} />
                  ) : (
                    scoped.mixed && <MixedChip breakdown={scoped.breakdown} />
                  )}
                  {saved && (
                    <Chip tone="ok">
                      <Check size={12} /> Saved
                    </Chip>
                  )}
                </div>
              ) : undefined
            }
            hint="A thread can still switch harness and model from the composer."
          >
            <DefaultsForm snapshot={snapshot} value={value} onChange={change} />
          </Group>
        )}
      </SettingsSubpages>
    </>
  );
}

/** Dictation in the composer and the browser tools: both kept by this machine, each behind a switch. */
function VoicePage() {
  const { scope, machines } = useScope();
  const voice = useVoiceSettings();
  const remote =
    scope.mode === "machine"
      ? machines.find((machine) => machine.host === scope.host && !machine.local)
      : undefined;
  return (
    <>
      <SettingsScopePill machineOnly />
      {remote ? (
        <Group title="Voice and computer use">
          <Row
            title={`Set these on ${remote.name} itself`}
            subtitle="Dictation, browser tools and desktop control are kept by each machine."
          />
        </Group>
      ) : (
        <SettingsSubpages
          title="Voice & computer use"
          pages={[
            {
              title: "Dictation",
              description: "Use your voice in the composer.",
              icon: Mic,
              summary: voice.generator ? "On" : "Off",
              content: <VoiceGroup />,
            },
            {
              title: "Browser tools",
              description: "Give agents access to browser tools.",
              icon: Globe,
              content: <ComputerUseGroup />,
            },
            {
              title: "Desktop control",
              description: "Manage access to the mouse, keyboard and screen.",
              icon: Monitor,
              content: <DesktopControlGroup />,
            },
          ]}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------- appearance

// ---------------------------------------------------------------- the panel

/**
 * Settings in the app's own frame (docs/design.md › Settings): the sidebar keeps
 * its title row (the gear there closes Settings) and swaps its thread list for
 * this section list, and the main column swaps its view for the page. The
 * thread list and the view stay mounted underneath, hidden and inert, so Esc,
 * ⌘, or the gear put you back exactly where you were.
 */
export function SettingsNav() {
  const section = useApp((s) => s.settings) ?? "general";
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchSettings(query), [query]);
  const resultsScroll = useRef<HTMLDivElement>(null);
  const [navFade, setNavFade] = useState({ top: false, bottom: true });
  const syncNavFade = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const top = el.scrollTop > 8;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 8;
    setNavFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);
  useEffect(() => {
    const el = resultsScroll.current;
    if (!el) return;
    syncNavFade(el);
    const observer = new ResizeObserver(() => syncNavFade(el));
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncNavFade]);
  const virtualResults = useVirtualizer({
    count: query.trim() ? results.length : 0,
    getScrollElement: () => resultsScroll.current,
    estimateSize: () => 48,
    overscan: 5,
  });
  useEffect(() => {
    if (query.trim()) virtualResults.scrollToIndex(active, { align: "auto" });
  }, [active, query, virtualResults]);
  // A dot on each page that needs attention: the gear's dot says something does, the nav says where.
  const attention = useSettingsAttention();
  // The list takes focus when Settings opens: keys then land in Settings, never on the
  // thread they replaced. Not its first control, so no stray ring in the search field.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current?.focus({ preventScroll: true });
  }, []);

  const clear = () => {
    setQuery("");
    setActive(0);
  };

  const pick = (entry: SettingEntry) => {
    openSettingAt(entry.section, entry.title, settingTarget(entry.section, entry.title));
    clear();
    field.current?.blur();
  };

  // "/" puts the cursor in the search field, unless a field already has it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeEvent(e)) return;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      field.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ↑↓ move through the results, ⏎ picks one. The first Esc clears the search and
  // stops there; with nothing left to clear it closes Settings instead.
  const onFieldKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!results.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (i + step + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = results[active];
      if (entry) pick(entry);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) clear();
      else openSettings(null);
    }
  };

  return (
    <nav
      ref={nav}
      tabIndex={-1}
      aria-label="Settings sections"
      data-focus-area="sections"
      className="rc-in relative flex h-full min-h-0 flex-col gap-3 px-3 pb-3 outline-none"
    >
      <div className="gutter-stable shrink-0">
        <div className="flex h-8 items-center gap-2 rounded-md bg-fill-subtle px-2 text-body focus-within:bg-fill">
          <Search size={16} className="shrink-0 text-fg-muted" />
          <input
            ref={field}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onFieldKey}
            placeholder="Search settings"
            aria-label="Search settings"
            {...noTextHelpers}
            className="min-w-0 flex-1 bg-transparent font-medium text-fg outline-none placeholder:text-fg-muted"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                clear();
                field.current?.focus();
              }}
              className="flex size-4 shrink-0 items-center justify-center rounded-full text-fg-faint hover:text-fg"
            >
              <X size={12} strokeWidth={2.5} />
            </button>
          ) : (
            <Kbd>/</Kbd>
          )}
        </div>
      </div>
      <div
        ref={resultsScroll}
        onScroll={(event) => syncNavFade(event.currentTarget)}
        className={cx(
          "scroll-stable flex min-h-0 flex-1 flex-col pb-3",
          navFade.top && navFade.bottom
            ? "fade-y [--rc-fade-top:16px] [--rc-fade:12px]"
            : navFade.top
              ? "fade-y [--rc-fade-top:16px] [--rc-fade:0px]"
              : navFade.bottom
                ? "fade-bottom [--rc-fade:12px]"
                : undefined,
        )}
      >
        {query.trim() ? (
          results.length ? (
            <div
              role="listbox"
              aria-label="Settings results"
              className="relative shrink-0"
              style={{ height: virtualResults.getTotalSize() }}
            >
              {virtualResults.getVirtualItems().map((item) => {
                const i = item.index;
                const r = results[i]!;
                return (
                  <button
                    key={`${r.section}:${r.title}`}
                    style={{
                      position: "absolute",
                      top: item.start,
                      height: item.size,
                      width: "100%",
                    }}
                    aria-posinset={i + 1}
                    aria-setsize={results.length}
                    type="button"
                    role="option"
                    aria-selected={i === active}
                    onMouseMove={() => setActive(i)}
                    onClick={() => pick(r)}
                    className={cx(
                      "flex flex-col items-start rounded-md px-2 py-1.5 text-left",
                      i === active ? "bg-fill" : "hover:bg-fill",
                    )}
                  >
                    <span className="w-full truncate font-medium text-body">{r.title}</span>
                    <span className="w-full truncate text-caption text-fg-faint">
                      {r.subpage ? `${pageLabel(r.section)} › ${r.subpage}` : pageLabel(r.section)}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="px-2 py-1.5 text-caption text-fg-muted">Nothing matches “{query.trim()}”.</p>
          )
        ) : (
          <SettingsSectionList
            groups={NAV}
            section={section}
            attention={attention}
            onOpen={(id) => openSettings(id)}
          />
        )}
      </div>
      {navFade.bottom && !query.trim() && (
        <ChevronDown
          aria-hidden
          size={14}
          className="pointer-events-none absolute bottom-0 self-center text-fg-muted"
        />
      )}
    </nav>
  );
}

/** The open Settings page, in the main column in place of the view. */
export function SettingsPage() {
  const section = useApp((s) => s.settings) ?? "general";
  const machine = useApp((s) => s.settingsMachine);
  const current = PAGES.find((s) => s.id === section) ?? PAGES[0]!;
  const fallbackLabel = section === "machines" && machine ? "Machine settings" : current.label;
  const [pageMeta, setPageMeta] = useState<SettingsPageMeta | null>(null);
  const [titleSlot, setTitleSlot] = useState<HTMLDivElement | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [metaSlot, setMetaSlot] = useState<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const displayTitle = pageMeta?.title ?? fallbackLabel;
  const heroDescription = pageMeta ? pageMeta.description : current.description;
  const HeroIcon = pageMeta?.icon ?? current.icon;
  const pageAriaLabel = typeof displayTitle === "string" ? displayTitle : fallbackLabel;
  // The row to land on, set when a result is picked (in the nav or in ⌘K) and cleared once it is lit.
  const landing = useApp((s) => s.settingsLanding);
  // The server's warnings are read once when Settings opens, if no page has read them.
  useEffect(() => {
    if (useMachines.getState().server === null) void refreshServerService();
  }, []);

  const pageKey = `${section}:${machine ?? ""}`;
  const lastPage = useRef(pageKey);
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    if (lastPage.current !== pageKey) {
      lastPage.current = pageKey;
      main.scrollTop = 0;
      setScrolled(false);
    }
    const sync = () => {
      const heading = titleRef.current;
      if (!heading) return;
      const passed =
        heading.getBoundingClientRect().bottom <= main.getBoundingClientRect().top + HEADER_HEIGHT;
      setScrolled((prev) => (prev === passed ? prev : passed));
    };
    sync();
    main.addEventListener("scroll", sync, { passive: true });
    return () => main.removeEventListener("scroll", sync);
  }, [pageKey]);

  // The picked row lands: scroll to it once the page is on screen, then light it
  // for a moment. The class comes off in a timer of its own, so the effect can
  // clear its target at once without leaving a row lit.
  useEffect(() => {
    if (!landing || landing.section !== section) return;
    let frame = 0;
    let tries = 0;
    const land = () => {
      const main = mainRef.current;
      const row =
        main &&
        (findSetting(main, landing.title, true) ??
          (landing.fallback ? findSetting(main, landing.fallback, true) : undefined));
      if (!row && tries++ < LANDING_FRAMES) {
        frame = requestAnimationFrame(land);
        return;
      }
      settingLanded();
      const target = row ?? main?.querySelector<HTMLElement>("h1");
      if (!target) return;
      target.scrollIntoView({ block: "center" });
      focusSetting(target);
      if (!row) return;
      row.classList.add("rc-setting-hit");
      window.setTimeout(() => row.classList.remove("rc-setting-hit"), 1200);
    };
    frame = requestAnimationFrame(land);
    return () => cancelAnimationFrame(frame);
  }, [landing, section]);

  return (
    <section aria-label="Settings" data-tab-free className="relative flex min-w-0 flex-1 flex-col">
      <RowResets>
        <SettingsHeaderProvider
          titleSlot={titleSlot}
          headerSlot={headerSlot}
          metaSlot={metaSlot}
          setMeta={setPageMeta}
        >
          <PanelHeader
            title={displayTitle}
            back={pageMeta?.back}
            scrolled={scrolled}
            onSlotRef={setHeaderSlot}
          />
          <main
            ref={mainRef}
            aria-label={pageAriaLabel}
            data-focus-area="section"
            className="scroll-stable-both min-h-0 flex-1"
          >
            <div
              key={`${section}:${machine ?? ""}`}
              className={cx(
                "rc-in @container mx-auto w-full px-4 pb-24",
                section === "usage" ? "max-w-[960px]" : "max-w-[840px]",
              )}
              style={{ paddingTop: HEADER_HEIGHT + 24 }}
            >
              <div
                ref={titleRef}
                data-setting={typeof displayTitle === "string" ? displayTitle : undefined}
                data-hidden={scrolled ? "true" : "false"}
                className="rc-settings-page-title mb-8"
              >
                <div className="relative flex flex-col items-center gap-1.5 rounded-xl bg-surface p-6">
                  <div className="flex max-w-full flex-wrap items-center gap-2 self-start has-[>div:only-child:empty]:hidden @min-[36rem]:absolute top-3 left-3 @min-[36rem]:max-w-[calc(50%-3rem)]">
                    {pageMeta?.back && <ParentCrumb back={pageMeta.back} hero active={!scrolled} />}
                    <div ref={setMetaSlot} className="flex min-w-0 items-center gap-2 empty:hidden" />
                  </div>
                  <div
                    aria-hidden
                    className="mb-1.5 flex size-12 items-center justify-center rounded-xl bg-surface-2 text-fg shadow-1"
                  >
                    <HeroIcon size={24} strokeWidth={1.6} />
                  </div>
                  <div className="flex min-h-7 max-w-full items-center justify-center gap-2">
                    <h1
                      tabIndex={-1}
                      className="min-w-0 truncate font-semibold text-fg text-title tracking-tight"
                    >
                      {displayTitle}
                    </h1>
                    {pageMeta?.badge}
                  </div>
                  <p className="min-h-10 max-w-[52ch] text-center text-balance text-callout text-fg-muted leading-5">
                    {heroDescription}
                  </p>
                  <div className="flex max-w-full items-center justify-end has-[.sr-only+div:empty]:hidden @min-[36rem]:absolute top-3 right-3 @min-[36rem]:max-w-[calc(50%-3rem)]">
                    <PageActions slotRef={setTitleSlot} active={!scrolled} />
                  </div>
                </div>
              </div>
              <ConfigIssueNotice />
              <Suspense fallback={<Loading error={null} />}>
                {section === "general" && <GeneralPage />}
                {section === "chat" && <ChatPage />}
                {section === "permissions" && <PermissionsPage />}
                {section === "agents" && <AgentsPage />}
                {section === "orchestration" && <OrchestrationPage />}
                {section === "voice" && <VoicePage />}
                {section === "connections" && <ConnectionsPage />}
                {(section === "mcp" || section === "skills") && (
                  <CapabilitiesPage key={section} section={section} />
                )}
                {section === "remote" && <RemoteAccessPage />}
                {section === "outside" && <OutsideAgentsPage />}
                {section === "machines" &&
                  (machine ? <MachineSettingsPage id={machine} /> : <MachinesPage />)}
                {section === "appearance" && <AppearancePage />}
                {section === "keyboard" && <ShortcutsPage />}
                {section === "usage" && <UsagePage />}
                {section === "statistics" && <StatisticsPage />}
                {section === "diagnostics" && <DiagnosticsPage />}
                {section === "about" && <AboutPage />}
              </Suspense>
            </div>
          </main>
        </SettingsHeaderProvider>
      </RowResets>
    </section>
  );
}

function PageActions({ slotRef, active }: { slotRef: (el: HTMLDivElement | null) => void; active: boolean }) {
  const save = useSettingsSave();
  const resets = useRowResets();
  const statusText = save.pending
    ? "Saving…"
    : save.error
      ? `Could not save: ${save.error}`
      : save.saved
        ? "Saved"
        : "";
  return (
    <div
      aria-hidden={!active || undefined}
      inert={!active || undefined}
      className="flex min-w-0 items-center gap-2 @max-[32rem]:flex-wrap"
    >
      <span
        role={active ? "status" : undefined}
        className={statusText ? "text-caption text-fg-muted" : "sr-only"}
      >
        {statusText}
      </span>
      {resets.count > 0 && <Action onClick={() => resets.restore()}>Restore defaults</Action>}
      <div ref={slotRef} className="flex min-w-0 items-center gap-2 @max-[32rem]:flex-wrap empty:hidden" />
    </div>
  );
}

type ParentLink = { label: string; onClick: () => void };

function ParentCrumb({ back, active, hero = false }: { back: ParentLink; active: boolean; hero?: boolean }) {
  return (
    <div className={cx("flex min-w-0 items-center gap-2", hero && "max-w-full")}>
      <Pill tabIndex={active ? 0 : -1} onClick={back.onClick} className="min-w-0 max-w-full pl-2">
        <ChevronLeft size={16} className="shrink-0" />
        <span className="min-w-0 max-w-40 truncate">{back.label}</span>
      </Pill>
      <span aria-hidden className={cx("text-body text-fg-faint", hero && "hidden")} data-tauri-drag-region>
        /
      </span>
    </div>
  );
}

/**
 * The Settings floating glass header — the same `.rc-header-glass` chrome as thread screens,
 * aligned with the 760px content column below. Its breadcrumb (`Settings / <page>`) and actions
 * stay hidden while the large in-page title row is in view, then glide in smoothly together once
 * the title row scrolls behind it.
 */
function PanelHeader({
  title,
  back,
  scrolled,
  onSlotRef,
}: {
  title: ReactNode;
  back?: ParentLink;
  scrolled: boolean;
  onSlotRef: (el: HTMLDivElement | null) => void;
}) {
  const sidebarHidden = useApp((s) => s.sidebarHidden);
  const lightsInset = useLightsInset();
  const controlsInset = windowControlsInset(appPlatform());
  const maximizes = appPlatform() === "windows";
  return (
    <header
      data-tauri-drag-region
      onDoubleClick={maximizes ? onTitleRowDoubleClick : undefined}
      className="rc-header-glass @container absolute inset-x-0 top-0 z-10 flex items-center"
      style={{
        height: HEADER_HEIGHT,
        ...(controlsInset ? { paddingRight: controlsInset } : null),
      }}
    >
      {sidebarHidden && (
        <div className="absolute top-1/2 z-20 -translate-y-1/2" style={{ left: lightsInset }}>
          <SidebarCluster />
        </div>
      )}
      <div
        aria-hidden={!scrolled}
        inert={!scrolled || undefined}
        data-shown={scrolled ? "true" : "false"}
        data-tauri-drag-region
        className="rc-settings-header-bar mx-auto flex h-full w-full max-w-[840px] items-center gap-3 px-8"
        style={
          sidebarHidden
            ? { paddingLeft: `max(2rem, calc(${lightsInset}px + 116px - max(0px, (100cqw - 760px) / 2)))` }
            : undefined
        }
      >
        <div className="flex min-w-0 flex-1 items-center gap-2" data-tauri-drag-region>
          {back ? (
            <ParentCrumb back={back} active={scrolled} />
          ) : (
            <>
              <span className="shrink-0 font-medium text-body text-fg-muted" data-tauri-drag-region>
                Settings
              </span>
              <span aria-hidden className="shrink-0 text-body text-fg-faint" data-tauri-drag-region>
                /
              </span>
            </>
          )}
          <span className="min-w-0 truncate font-semibold text-body text-fg" data-tauri-drag-region>
            {title}
          </span>
        </div>
        <PageActions slotRef={onSlotRef} active={scrolled} />
      </div>
    </header>
  );
}

/**
 * The row (or group) the search index named, by its title. A few titles carry
 * live state after them (the engine's status, the app's version), so the index
 * names the part that stays and a prefix finds it.
 */
