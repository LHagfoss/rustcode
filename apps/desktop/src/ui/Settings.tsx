import "./Settings.css";
import { useVirtualizer } from "@tanstack/react-virtual";
import { create } from "zustand";
import { KEYBOARD_NAV } from "../lib/focusModality";
import { appPlatform } from "../lib/platform";
import { ComputerUseGroup } from "./ComputerUseGroup";
import { CustomModels } from "./CustomModels";
import { DesktopControlGroup } from "./DesktopControlGroup";
import { ProjectGenerators } from "./ProjectGenerators";
import { ProjectMemory } from "./ProjectMemory";
import { GeneralPage } from "./SettingsGeneral";
import { SettingsPreviewChoice } from "./SettingsPreviewChoice";
import { findSetting, focusSetting, LANDING_FRAMES, SettingsSubpages } from "./SettingsSubpages";
import { TextGeneration } from "./TextGeneration";
import { TITLEBAR_HEIGHT, TitlebarRow } from "./Titlebar";
import { VoiceGroup } from "./VoiceGroup";
import { onTitleRowDoubleClick, windowControlsCardInset } from "./WindowControls";

// Settings fills the window. The shell stays mounted behind it,
// inert, so closing Settings shows the thread exactly where it was.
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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ACTIVITY_DETAIL_LABEL, type ActivityDetail } from "../lib/activityDetail";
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
  setActivityDetail,
  setChatWidth,
  setShowNewThreadPrompts,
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
  Info,
  Laptop,
  Layers,
  MessageSquare,
  Mic,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  X,
} from "./icons";
import {
  Blocks,
  BookOpen,
  ChartColumn,
  Keyboard,
  KeyRound,
  Network,
  Palette,
  Plug,
  Stethoscope,
} from "./iconsExtra";

import { RestartToApply } from "./RestartToApply";
import { AboutPage } from "./SettingsAbout";
import { AppearancePage } from "./SettingsAppearance";
import { ConnectionsPage } from "./SettingsConnections";
import { OrchestrationPage } from "./SettingsOrchestration";

const PluginsPage = lazy(() => import("./PluginsPage"));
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

import { HarnessSetup } from "./Onboarding";
import {
  ClusterButton,
  cx,
  Kbd,
  MenuSearchField,
  noTextHelpers,
  Pill,
  Segments,
  Spinner,
  Switch,
  Tooltip,
} from "./primitives";
import { RemoteAccessPage } from "./RemoteAccessPage";
import { ScopedHarnessList } from "./ScopedHarnesses";
import { MixedChip, SettingsScopePill, SourceChip } from "./SettingsScope";
import { ShortcutsPage } from "./ShortcutSettings";

const StatisticsPage = lazy(() => import("./StatisticsPage").then((m) => ({ default: m.StatisticsPage })));

import { refreshServerService, useMachines } from "../state/machines";
import { useSettingsAttention } from "../state/settingsAttention";
import { moveSettingsFocus, type SettingsNavPage, SettingsSectionList } from "./SettingsSectionList";
import { SETTINGS_INDEX, type SettingEntry, searchSettings, settingTarget } from "./settingsIndex";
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
    heading: "App",
    pages: [
      {
        id: "general",
        label: "General",
        description: "Folders, recovery, notifications, and system.",
        icon: Gear,
      },
      {
        id: "chat",
        label: "Chat",
        description: "Layout, tool calls, and composer.",
        icon: MessageSquare,
      },
      {
        id: "appearance",
        label: "Appearance",
        description: "Themes, text, and backgrounds.",
        icon: Palette,
      },
      {
        id: "keyboard",
        label: "Keyboard",
        description: "Keyboard shortcuts.",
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
        description: "Accounts, defaults, and memory.",
        icon: Layers,
      },
      {
        id: "orchestration",
        label: "Delegation",
        description: "Subagents, workflows, and presets.",
        icon: Network,
      },
      {
        id: "plugins",
        label: "Plugins",
        description: "Install optional tools on this machine.",
        icon: Blocks,
      },
      {
        id: "mcp",
        label: "MCP Servers",
        description: "Connected MCP tool servers.",
        icon: Blocks,
      },
      {
        id: "skills",
        label: "Skills",
        description: "Reusable agent skills.",
        icon: BookOpen,
      },
      {
        id: "connections",
        label: "Connections",
        description: "GitHub, model accounts, and apps.",
        icon: KeyRound,
      },
      {
        id: "voice",
        label: "Voice & computer use",
        description: "Dictation, browser, and desktop control.",
        icon: Mic,
      },
    ],
  },
  {
    // Other computers, phones and agents that work with this app.
    heading: "Access & devices",
    pages: [
      {
        id: "permissions",
        label: "Permissions",
        description: "Default access and approvals.",
        icon: ShieldCheck,
      },
      {
        id: "machines",
        label: "Machines",
        description: "Paired machines and sync.",
        icon: Laptop,
      },
      {
        id: "remote",
        label: "Remote access",
        description: "Phones and browsers.",
        icon: Smartphone,
      },
      {
        id: "outside",
        label: "Outside agents",
        description: "External ACP and MCP clients.",
        icon: Plug,
      },
    ],
  },
  {
    heading: "Activity",
    pages: [
      {
        id: "usage",
        label: "Usage",
        description: "Plan limits and reset times.",
        icon: Gauge,
      },
      {
        id: "statistics",
        label: "Statistics",
        description: "Activity, tokens, and costs.",
        icon: ChartColumn,
      },
    ],
  },
  {
    heading: "System",
    pages: [
      {
        id: "diagnostics",
        label: "Diagnostics",
        description: "Server health and logs.",
        icon: Stethoscope,
      },
      {
        id: "about",
        label: "About",
        description: "Version, updates, and setup.",
        icon: Info,
      },
    ],
  },
];

const PAGES: Page[] = NAV.flatMap((group) => group.pages);

const SEARCH_ENTRIES: SettingEntry[] = [
  ...PAGES.filter((p) => !SETTINGS_INDEX.some((e) => e.section === p.id && e.title === p.label)).map(
    ({ id, label }) => ({ section: id, title: label }),
  ),
  ...SETTINGS_INDEX,
];

const pageLabel = (id: SettingsSection) => PAGES.find((p) => p.id === id)?.label ?? id;

// ---------------------------------------------------------------- pages

const ACTIVITY_DETAIL_HINT: Record<ActivityDetail, string> = {
  detailed: "Scroll through tool calls. Open a call to see its output and changes.",
  compact: "Open Working or Worked to see the steps behind a reply.",
  hidden: "Only replies show. Approvals and errors always show.",
};

function ChatPage() {
  const smartUi = useApp((s) => s.smartUi);
  const smartUiPending = useApp((s) => s.smartUiPending);
  const headerCount = useApp((s) => s.headerButtons.length);
  const chatWidth = useApp((s) => s.chatWidth);
  const activityDetail = useApp((s) => s.activityDetail);
  const showNewThreadPrompts = useApp((s) => s.showNewThreadPrompts);
  const [linkPreviews, setLinkPreviewsState] = useState(linkPreviewsEnabled);
  const [nextPrompt, setNextPromptState] = useState(nextPromptEnabled);
  const richComposer = useSyncExternalStore(onRichComposerChange, richComposerEnabled, richComposerEnabled);
  return (
    <SettingsSubpages
      title="Chat"
      pages={[
        {
          title: "Thread header buttons",
          preview: `${headerCount} shown`,
          content: (
            <Group>
              <HeaderButtonsSetting />
            </Group>
          ),
        },
      ]}
    >
      <Group title="Display" intro="Choose how much space messages use.">
        <Row
          stacked
          title="Chat width"
          reset={
            chatWidth !== SETTINGS_DEFAULTS.chatWidth
              ? () => setChatWidth(SETTINGS_DEFAULTS.chatWidth)
              : undefined
          }
        >
          <SettingsPreviewChoice<ChatWidth>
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
      </Group>
      <Group title="Replies" intro="Choose what can appear inside a message.">
        <Row
          title="Activity detail"
          reset={
            activityDetail !== SETTINGS_DEFAULTS.activityDetail
              ? () => setActivityDetail(SETTINGS_DEFAULTS.activityDetail)
              : undefined
          }
          subtitle={ACTIVITY_DETAIL_HINT[activityDetail]}
        >
          <Choice<ActivityDetail>
            label="Activity detail"
            value={activityDetail}
            onChange={setActivityDetail}
            options={(["detailed", "compact", "hidden"] as const).map((value) => ({
              value,
              label: ACTIVITY_DETAIL_LABEL[value],
            }))}
          />
        </Row>

        <Row
          title="Smart UI"
          reset={smartUi ? undefined : () => setSmartUi(SETTINGS_DEFAULTS.smartUi)}
          subtitle="Show interactive content in a sandbox."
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
          subtitle="Show link titles and icons without cookies."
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
      </Group>
      <Group title="Composer" intro="Suggestions and formatting while you write.">
        <Row
          title="New-thread prompt suggestions"
          reset={
            showNewThreadPrompts === SETTINGS_DEFAULTS.showNewThreadPrompts
              ? undefined
              : () => setShowNewThreadPrompts(SETTINGS_DEFAULTS.showNewThreadPrompts)
          }
        >
          <Switch
            label="New-thread prompt suggestions"
            checked={showNewThreadPrompts}
            onChange={setShowNewThreadPrompts}
          />
        </Row>
        <Row
          title="Format messages as you type"
          reset={
            richComposer === RICH_COMPOSER_DEFAULT ? undefined : () => setRichComposer(RICH_COMPOSER_DEFAULT)
          }
          subtitle="Preview Markdown while typing."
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
          subtitle="Tab accepts, Esc dismisses."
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
  const [customModels, setCustomModels] = useState(false);
  const thisMachine = scope.mode === "this";
  const chosenProject = useProjectScope((state) => state.project);
  const [saved, setSaved] = useState(false);
  const [panel, setPanel] = useState<"manage" | "setup" | "add">("manage");
  const adding = panel === "add";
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
                  headed: true,
                  content: <TextGeneration />,
                },
                ...(chosenProject
                  ? [
                      {
                        title: "Project generators",
                        headed: true,
                        content: <ProjectGenerators project={chosenProject} />,
                      },
                    ]
                  : []),
                {
                  title: "Memory",
                  headed: true,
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
                <Segments<"manage" | "setup" | "add">
                  label="Harnesses"
                  tabs={{ controls: "harness-panel" }}
                  value={panel}
                  onChange={setPanel}
                  options={[
                    { value: "manage", label: "Manage" },
                    ...(snapshot.unsupported ? [] : [{ value: "setup" as const, label: "Set up" }]),
                    { value: "add", label: "Catalog" },
                  ]}
                />
              ) : undefined
            }
            action={
              thisMachine && panel === "manage" && (snapshot.harnesses.length > 4 || harnessQuery) ? (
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
                ? panel !== "manage"
                  ? undefined
                  : "Select a harness for accounts and settings. Use Set up to install or sign in, or Catalog for more agents."
                : "A switch here turns a harness on or off on every connected machine."
            }
          >
            {thisMachine ? (
              <div
                id="harness-panel"
                role="tabpanel"
                aria-label={adding ? "Catalog" : panel === "setup" ? "Set up" : "Manage"}
              >
                <div hidden={!adding}>
                  <AddHarnessPanel
                    onClose={() => setPanel("manage")}
                    onAdded={(name) => {
                      setHarnessQuery(name);
                      setPanel("manage");
                    }}
                  />
                </div>
                {panel === "setup" && <HarnessSetup />}
                <div hidden={panel !== "manage"}>
                  <HarnessList snapshot={snapshot} query={harnessQuery} />
                </div>
              </div>
            ) : (
              <ScopedHarnessList targets={targets} writes={writes} />
            )}
          </Group>
        </div>
        {thisMachine && !snapshot.unsupported && (
          <Group
            title="Custom models"
            action={<Action onClick={() => setCustomModels(true)}>Add model</Action>}
          >
            <p className="px-4 py-3 text-callout text-fg-muted">
              Add or manage models from Ollama, LM Studio or an OpenAI-compatible URL.
            </p>
            {customModels && <CustomModels onClose={() => setCustomModels(false)} />}
          </Group>
        )}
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
            subtitle="Dictation, browser tools and desktop control are per-machine."
          />
        </Group>
      ) : (
        <SettingsSubpages
          title="Voice & computer use"
          pages={[
            {
              title: "Dictation",
              headed: true,
              content: <VoiceGroup />,
            },
            {
              title: "Browser tools",
              headed: true,
              content: <ComputerUseGroup />,
            },
            {
              title: "Desktop control",
              headed: true,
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

const useSettingsSearch = create(() => ({ query: "", active: 0 }));
const clearSearch = () => useSettingsSearch.setState({ query: "", active: 0 });

function chooseResult(entry: SettingEntry) {
  clearSearch();
  openSettingAt(entry.section, entry.title, settingTarget(entry.section, entry.title));
}

function SettingsNav() {
  const section = useApp((s) => s.settings) ?? "general";
  const { query, active } = useSettingsSearch();
  useEffect(() => clearSearch, []);
  const field = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchSettings(query, SEARCH_ENTRIES), [query]);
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
    if (!query.trim()) el.querySelector(`[data-section="${section}"]`)?.scrollIntoView({ block: "nearest" });
    syncNavFade(el);
    const observer = new ResizeObserver(() => syncNavFade(el));
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncNavFade, section, query]);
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

  const pick = (entry: SettingEntry) => {
    chooseResult(entry);
    field.current?.blur();
  };

  // "/" puts the cursor in the search field, unless a field already has it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeEvent(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (nav.current) moveSettingsFocus(e, nav.current);
      if (e.key !== "/") return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      document.documentElement.setAttribute(KEYBOARD_NAV, "");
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
      if (!query.trim()) {
        document.documentElement.setAttribute(KEYBOARD_NAV, "");
        nav.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
        return;
      }
      if (!results.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      useSettingsSearch.setState({ active: (active + step + results.length) % results.length });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = results[active];
      if (entry) {
        pick(entry);
        document.documentElement.setAttribute(KEYBOARD_NAV, "");
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) clearSearch();
      else {
        openSettings(null);
        document.documentElement.setAttribute(KEYBOARD_NAV, "");
      }
    }
  };

  return (
    <nav
      ref={nav}
      tabIndex={-1}
      aria-label="Settings sections"
      data-focus-area="sections"
      className="relative flex h-full min-h-0 flex-col gap-3 px-3 pb-5 outline-none"
    >
      <div className="gutter-stable shrink-0">
        <div className="flex h-8 items-center gap-2 rounded-md border border-border bg-fill-subtle px-2 text-callout focus-within:border-border-strong focus-within:bg-fill keyboard:focus-within:ring-2 keyboard:focus-within:ring-focus/40 keyboard:focus-within:ring-inset">
          <Search size={16} className="shrink-0 text-fg-muted" />
          <input
            data-no-ring
            ref={field}
            value={query}
            onChange={(e) => {
              useSettingsSearch.setState({ query: e.target.value, active: 0 });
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
                clearSearch();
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
          "scroll-stable -mx-1 -mt-1 flex min-h-0 flex-1 scroll-py-4 flex-col px-1 pt-1 pb-7",
          navFade.top && navFade.bottom
            ? "fade-y [--rc-fade-top:16px] [--rc-fade:24px]"
            : navFade.top
              ? "fade-y [--rc-fade-top:16px] [--rc-fade:0px]"
              : navFade.bottom
                ? "fade-bottom [--rc-fade:24px]"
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
                const label = pageLabel(r.section);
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
                    onMouseEnter={() => useSettingsSearch.setState({ active: i })}
                    onClick={() => pick(r)}
                    className={cx(
                      "flex flex-col items-start rounded-md px-2 py-1.5 text-left",
                      i === active ? "bg-fill-strong" : "hover:bg-fill",
                    )}
                  >
                    <span className="w-full truncate font-medium text-body">{r.title}</span>
                    <span className="w-full truncate text-caption text-fg-muted">
                      {r.title === label ? "Settings page" : r.subpage ? `${label} › ${r.subpage}` : label}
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
          className="pointer-events-none absolute bottom-1.5 self-center text-fg-muted"
        />
      )}
    </nav>
  );
}

function SettingsTitlebar({ children }: { children: ReactNode }) {
  const platform = appPlatform();
  return (
    <header
      ref={observeSettingsHeader}
      data-tauri-drag-region
      onDoubleClick={platform === "windows" ? onTitleRowDoubleClick : undefined}
      style={{
        minHeight: TITLEBAR_HEIGHT,
        paddingRight: windowControlsCardInset(platform) || undefined,
      }}
      className="rc-header-glass rc-settings-titlebar sticky top-0 z-10 flex flex-wrap items-center gap-x-2 gap-y-1 py-0.5 pr-2 pl-4 @max-[38rem]:gap-x-1 @max-[38rem]:pl-6"
    >
      {children}
    </header>
  );
}

function SearchPreview() {
  const { query, active } = useSettingsSearch();
  const matches = searchSettings(query, SEARCH_ENTRIES);
  const match = matches[active];
  const page = PAGES.find((p) => p.id === match?.section);
  const related = SETTINGS_INDEX.filter((e) => e.section === match?.section && e !== match).slice(0, 5);
  return (
    <div className="@container scroll-stable absolute inset-0 z-20">
      <SettingsTitlebar>
        <div data-tauri-drag-region className="flex min-w-0 items-center gap-2 text-body text-fg-muted">
          <Search size={16} className="pointer-events-none" />
          <span className="pointer-events-none @max-[36rem]:hidden">Settings</span>
          <span aria-hidden className="pointer-events-none text-fg-faint @max-[36rem]:hidden">
            /
          </span>
          <h1 className="pointer-events-none truncate font-semibold text-fg">
            {match ? "Search results" : "No results"}
          </h1>
        </div>
      </SettingsTitlebar>
      <div className="rc-settings-page max-w-[808px] px-6 pt-6">
        {match && page ? (
          <>
            <p className="mb-3 text-callout text-fg-muted">
              {match.title === page.label ? "Settings page" : page.label}
              {match.subpage && match.subpage !== match.title && ` › ${match.subpage}`}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-surface p-5">
              <h2 className="min-w-0 font-semibold text-title text-fg">{match.title}</h2>
              <Action onClick={() => chooseResult(match)}>
                {match.title === page.label ? "Open page" : "Open setting"}
              </Action>
            </div>
            {related.length > 0 && (
              <>
                <h2 className="mt-8 mb-2 px-4 font-semibold text-body">Also in {page.label}</h2>
                <div className="rule-rows overflow-hidden rounded-xl bg-surface">
                  {related.map((entry) => (
                    <button
                      key={entry.title}
                      type="button"
                      className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left hover:bg-fill"
                      onClick={() => chooseResult(entry)}
                    >
                      <span className="text-body text-fg">{entry.title}</span>
                      {entry.subpage && entry.subpage !== entry.title && (
                        <span className="text-callout text-fg-muted">{entry.subpage}</span>
                      )}
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        ) : (
          <p className="text-fg-muted">Try a shorter name or another keyword.</p>
        )}
      </div>
    </div>
  );
}

export function SettingsPage({ sidebarWidth }: { sidebarWidth: number }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      data-focus-scope=""
      data-tab-free
      className="fixed inset-0 z-30 flex overflow-hidden text-fg"
    >
      <div
        className="rc-settings-rail z-1 flex min-h-0 shrink-0 flex-col max-[960px]:max-w-[min(232px,32vw)]"
        style={{ width: sidebarWidth }}
      >
        <TitlebarRow className={cx("mt-2 mb-1 pr-3", appPlatform() === "mac" && "justify-end")}>
          <ClusterButton
            size="lg"
            label="Close Settings"
            tooltip="Close Settings (Esc)"
            className="shrink-0 text-fg-muted hover:text-fg"
            onClick={() => openSettings(null)}
          >
            <X size={16} />
          </ClusterButton>
        </TitlebarRow>
        <SettingsNav />
      </div>
      <SettingsContent />
    </div>
  );
}

function observeSettingsHeader(header: HTMLElement | null) {
  const scroller = header?.parentElement;
  if (!header || !scroller) return;
  const sync = () => {
    scroller.style.setProperty("--rc-settings-header-height", `${header.offsetHeight}px`);
  };
  sync();
  const observer = new ResizeObserver(sync);
  observer.observe(header);
  return () => observer.disconnect();
}

function SettingsContent() {
  const searching = useSettingsSearch((s) => Boolean(s.query.trim()));
  const section = useApp((s) => s.settings) ?? "general";
  const machine = useApp((s) => s.settingsMachine);
  const current = PAGES.find((s) => s.id === section) ?? PAGES[0]!;
  const fallbackLabel = section === "machines" && machine ? "Machine settings" : current.label;
  const [pageMeta, setPageMeta] = useState<SettingsPageMeta | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [metaSlot, setMetaSlot] = useState<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const displayTitle = pageMeta?.title ?? fallbackLabel;
  const description = pageMeta?.description ?? current.description;

  const pageAriaLabel = typeof displayTitle === "string" ? displayTitle : fallbackLabel;
  // The row to land on, set when a result is picked (in the nav or in ⌘K) and cleared once it is lit.
  const landing = useApp((s) => s.settingsLanding);
  // The server's warnings are read once when Settings opens, if no page has read them.
  useEffect(() => {
    if (useMachines.getState().server === null) void refreshServerService();
  }, []);

  const pageKey = `${section}:${machine ?? ""}`;
  useLayoutEffect(() => {
    if (pageKey && mainRef.current) mainRef.current.scrollTop = 0;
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
      if (!main || !target) return;
      for (
        let details = target.closest("details");
        details;
        details = details.parentElement?.closest("details") ?? null
      ) {
        details.open = true;
      }
      if (target.matches("h1")) main.scrollTop = 0;
      else target.scrollIntoView({ block: "center" });
      focusSetting(target);
      if (!row) return;
      row.classList.add("rc-setting-hit");
      window.setTimeout(() => row.classList.remove("rc-setting-hit"), 1200);
    };
    frame = requestAnimationFrame(land);
    return () => cancelAnimationFrame(frame);
  }, [landing, section]);

  return (
    <section
      aria-label="Settings"
      data-tab-free
      className="rc-main-panel relative flex min-w-0 flex-1 flex-col overflow-hidden bg-main"
    >
      {searching && <SearchPreview />}
      <div
        inert={searching}
        className={cx("relative flex min-h-0 flex-1 flex-col", searching && "invisible")}
      >
        <RowResets>
          <SettingsHeaderProvider headerSlot={headerSlot} metaSlot={metaSlot} setMeta={setPageMeta}>
            <main
              ref={mainRef}
              aria-label={pageAriaLabel}
              data-focus-area="section"
              className="rc-settings-content @container scroll-stable min-h-0 flex-1"
            >
              <SettingsTitlebar>
                <div
                  data-tauri-drag-region
                  style={{ minHeight: TITLEBAR_HEIGHT - 4 }}
                  className="flex min-w-0 flex-auto items-center gap-1.5 text-body text-fg-muted @max-[38rem]:gap-1 @max-[32rem]:basis-full"
                >
                  {pageMeta?.back ? (
                    <ParentCrumb back={pageMeta.back} />
                  ) : (
                    <span
                      data-tauri-drag-region
                      className="flex h-7 shrink-0 items-center gap-2 pr-2 @max-[38rem]:pr-0"
                    >
                      <current.icon size={16} className="pointer-events-none" />
                      <span className="pointer-events-none @max-[36rem]:hidden">Settings</span>
                    </span>
                  )}
                  <span
                    aria-hidden
                    data-tauri-drag-region
                    className={cx("shrink-0 text-fg-faint", !pageMeta?.back && "@max-[36rem]:hidden")}
                  >
                    /
                  </span>
                  <Tooltip label={pageMeta?.title} side="bottom">
                    <h1
                      tabIndex={-1}
                      data-setting={pageAriaLabel}
                      data-tauri-drag-region
                      className="min-w-0 truncate rounded-sm px-2 font-semibold text-fg outline-offset-0 @max-[38rem]:px-1"
                    >
                      {displayTitle}
                    </h1>
                  </Tooltip>
                  {pageMeta?.badge}
                </div>
                <div ref={setMetaSlot} className="flex min-w-0 max-w-full items-center gap-2 empty:hidden" />
                <PageActions slotRef={setHeaderSlot} />
              </SettingsTitlebar>
              <div
                key={pageKey}
                className={cx(
                  "rc-settings-page @container w-full px-6 pt-6 pb-24",
                  section === "usage" ? "max-w-[960px]" : "max-w-[808px]",
                )}
              >
                {description && <p className="mb-5 text-body text-fg-muted">{description}</p>}
                <ConfigIssueNotice />
                <Suspense fallback={<Loading error={null} />}>
                  {section === "general" && <GeneralPage />}
                  {section === "chat" && <ChatPage />}
                  {section === "permissions" && <PermissionsPage />}
                  {section === "agents" && <AgentsPage />}
                  {section === "orchestration" && <OrchestrationPage />}
                  {section === "voice" && <VoicePage />}
                  {section === "plugins" && <PluginsPage />}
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
      </div>
    </section>
  );
}

function PageActions({ slotRef }: { slotRef: (el: HTMLDivElement | null) => void }) {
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
    <div className="ml-auto flex min-w-0 items-center gap-2 @max-[32rem]:flex-wrap">
      <span role="status" className={statusText ? "text-caption text-fg-muted" : "sr-only"}>
        {statusText}
      </span>
      {resets.count > 0 && (
        <Action onClick={() => resets.restore()}>
          {resets.count > 1 ? `Restore defaults (${resets.count})` : "Restore default"}
        </Action>
      )}
      <div ref={slotRef} className="flex min-w-0 items-center gap-2 @max-[32rem]:flex-wrap empty:hidden" />
    </div>
  );
}

type ParentLink = { label: string; onClick: () => void };

function ParentCrumb({ back }: { back: ParentLink }) {
  return (
    <div className="-ml-2 flex shrink-0">
      <Pill onClick={back.onClick} className="min-w-0 max-w-full pl-2">
        <ChevronLeft size={16} className="shrink-0" />
        <span className="min-w-0 max-w-40 truncate">{back.label}</span>
      </Pill>
    </div>
  );
}

/**
 * The row (or group) the search index named, by its title. A few titles carry
 * live state after them (the engine's status, the app's version), so the index
 * names the part that stays and a prefix finds it.
 */
