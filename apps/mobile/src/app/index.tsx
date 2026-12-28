/**
 * Home: every thread the Mac shares, grouped the way the desktop sidebar
 * groups them.
 *
 * The header names the Mac and what the connection is doing; under it one
 * search field narrows the list. The list is live: a pushed thread list
 * replaces it, and a reconnect or a return to the foreground asks the host for
 * it again, so nothing needs a manual refresh (pull-to-refresh still works).
 *
 * The sections are `./thread-list` `listSections`: the threads the user pinned
 * at the top, then one list per project named by its folder, then a Settled row
 * at the foot that a tap opens. Inside a project the thread that needs the user
 * comes first, then the one that works, then the newest (`./rows`
 * `compareRows`); the state itself is the row's chip, so no thread is drawn
 * twice and none is hidden behind a "Working" heading. Tapping a row opens
 * `/thread/<id>`; that screen owns the attachment, so this one only navigates.
 */
import { Redirect, Stack, useRouter } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { connection, useConnection, useHosts } from '@/connection/app-connection';
import { hostFromEnvironment } from '@/connection/config';
import {
  connectionPill,
  failureMessage,
  listAvailability,
  retrySettled,
  type ListAvailability,
} from '@/connection/selectors-list';
import type { ConnectionFailure } from '@/connection/store';
import { ThreadRowItem } from '@/features/thread-list/thread-row';
import { useCollapsedProjects } from '@/features/thread-list/use-collapsed';
import { useOpenThread, useOpening } from '@/features/thread-list/use-open-thread';
import {
  type ListRowItem,
  type RowSection,
  type ThreadRow,
  buildThreadList,
  listSections,
  mergeThreads,
  searchThreadList,
  threadListCount,
  threadRow,
} from '@/features/thread-list/thread-list';
import { connectionRouteLabel } from '@/features/hosts/route-view';
import { useNow } from '@/features/thread-list/use-now';
import { isRelayAddress } from '@/remote/relay-address';
import type { ThreadId } from '@/remote/protocol';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, GlassSurface, ProjectMark, StatusPill, Tap } from '@/ui';

/** A section as `SectionList` takes it: its rows beside the heading's own data. */
type Section = RowSection & { data: ListRowItem[] };

/** A row's key, stable wherever the row is drawn. */
function itemKey(item: ListRowItem): string {
  return item.key;
}

export default function ThreadListScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const router = useRouter();
  const now = useNow();
  const configured = useMemo(() => hostFromEnvironment() !== null, []);
  const [refreshing, setRefreshing] = useState(false);
  /** A pull while offline asked for a retry; its spinner waits for the answer. */
  const [retrying, setRetrying] = useState(false);
  const [query, setQuery] = useState('');
  /** The Settled row at the foot is shut until the user opens it. */
  const [settledShown, setSettledShown] = useState(false);
  /** The rows whose delegate count was tapped: their delegates are drawn under them. */
  const [expanded, setExpanded] = useState<readonly ThreadId[]>([]);

  const savedHosts = useHosts((state) => state.hosts);
  const hostsLoaded = useHosts((state) => state.loaded);

  const phase = useConnection((state) => state.phase);
  const failure = useConnection((state) => state.failure);
  const address = useConnection((state) => state.address);
  const hostName = useConnection((state) => state.hostName);
  const shared = useConnection((state) => state.threads.threads);
  const saved = useConnection((state) => state.savedThreads);
  const marks = useConnection((state) => state.threadMarks);
  /** The id being reopened while the Mac starts it, and the last failure to. */
  const openingThreadId = useOpening((state) => state.openingThreadId);
  const listError = useOpening((state) => state.error);
  const openThread = useOpenThread();
  const collapsed = useCollapsedProjects((state) => state.collapsed);
  const toggleProject = useCollapsedProjects((state) => state.toggle);
  useEffect(() => {
    void useCollapsedProjects.getState().load();
  }, []);

  const pill = connectionPill({ phase, failure, ...(hostName === undefined ? {} : { hostName }) });
  // The retry is over once the connection is ready or has given up; retract the
  // spinner then, derived here rather than from an effect that would set state.
  if (retrying && retrySettled(phase)) setRetrying(false);
  const pullInProgress = refreshing || retrying;
  const availability = listAvailability({ phase });
  // Every thread on the Mac: the live ones plus each saved one, as rows with
  // the chip and the age they read at now.
  const allThreads = useMemo(() => mergeThreads(shared, saved.threads), [shared, saved.threads]);
  const rows = useMemo(
    () => allThreads.map((thread) => threadRow(thread, now, marks)),
    [allThreads, now, marks],
  );
  const list = useMemo(() => buildThreadList(rows, now), [rows, now]);
  const searched = useMemo(() => searchThreadList(list, now, query), [list, now, query]);
  const searching = query.trim() !== '';
  const expandedSet = useMemo(() => new Set(expanded), [expanded]);
  const sections: Section[] = useMemo(
    () =>
      listSections(searched, {
        settledOpen: settledShown,
        searching,
        expanded: expandedSet,
        collapsed,
      }).map((section) => ({ ...section, data: section.items })),
    [searched, settledShown, searching, expandedSet, collapsed],
  );
  const everyThreadCount = useMemo(() => threadListCount(list), [list]);
  const shownCount = useMemo(() => threadListCount(searched), [searched]);
  const searchable = allThreads.length > 0 || searching;

  const toggleSettled = useCallback(() => {
    setSettledShown((open) => !open);
  }, []);

  const toggleDelegates = useCallback((threadId: ThreadId) => {
    setExpanded((open) =>
      open.includes(threadId) ? open.filter((held) => held !== threadId) : [...open, threadId],
    );
  }, []);

  const refresh = useCallback(async () => {
    // While the app is offline a pull means "try the connection again"; once it
    // is ready it means "ask the Mac for the list".
    if (phase !== 'ready') {
      setRetrying(true);
      connection.retry();
      return;
    }
    setRefreshing(true);
    try {
      await connection.refreshThreads();
      await connection.refreshSavedThreads();
    } catch {
      // The list's own state says what went wrong; the pull is not an error path.
    } finally {
      setRefreshing(false);
    }
  }, [phase]);

  const retry = useCallback(() => {
    connection.retry();
  }, []);

  // Every handler the rows share is stable, so a row only re-renders when its
  // own thread, chip or marks change (`ThreadRowItem` is memoized).
  const pressRow = useCallback(
    (item: ListRowItem) => {
      void openThread(item.row.thread.threadId);
    },
    [openThread],
  );
  const longPressRow = useCallback(
    (item: ListRowItem) =>
      router.push({ pathname: '/thread-actions', params: { id: item.row.thread.threadId } }),
    [router],
  );
  const showDelegates = useCallback(
    (row: ThreadRow) => toggleDelegates(row.thread.threadId),
    [toggleDelegates],
  );
  const renderRow = useCallback(
    ({ item }: { item: ListRowItem }) => (
      <ThreadRowItem
        item={item}
        opening={openingThreadId === item.row.thread.threadId}
        expanded={expandedSet.has(item.row.thread.threadId)}
        onPress={pressRow}
        onLongPress={longPressRow}
        {...(item.row.delegates.length > 0 ? { onToggleDelegates: showDelegates } : {})}
      />
    ),
    [openingThreadId, expandedSet, pressRow, longPressRow, showDelegates],
  );
  const renderHeading = useCallback(
    ({ section }: { section: Section }) => (
      <SectionHeading
        section={section}
        styles={styles}
        {...(searching ? {} : { onToggleSettled: toggleSettled, onToggleProject: toggleProject })}
        {...(availability === 'ready'
          ? {
              onNewInProject: (path: string) =>
                router.push({ pathname: '/new-thread', params: { path } }),
            }
          : {})}
      />
    ),
    [styles, searching, toggleSettled, toggleProject, availability, router],
  );

  if (!hostsLoaded) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color={theme.colors.textMuted} />
      </View>
    );
  }

  // Nothing paired and no host named by the build: there is nothing to be.
  if (savedHosts.length === 0 && !configured) {
    return <Redirect href="/pair" />;
  }

  const needsPairing = savedHosts.length > 0 && savedHosts.every((host) => host.needsPairing);
  const subtitle =
    hostName !== undefined && hostName.trim() !== ''
      ? `RustCode on ${hostName.trim()}${
          phase === 'ready' && address && isRelayAddress(address) ? ' · via relay' : ''
        }`
      : address
        ? connectionRouteLabel(address)
        : 'Threads on your Mac';

  const listHeader = (
    <View style={styles.listHeader}>
      {phase === 'ready' ? null : (
      <View style={styles.statusRow}>
        <GlassSurface style={styles.statusGlass}>
          <StatusPill
            label={pill.label}
            tone={pill.tone}
            busy={availability === 'loading'}
          />
          <Text style={styles.statusHost} numberOfLines={1}>
            {subtitle}
          </Text>
        </GlassSurface>
        {pill.retry ? (
          <Button label="Retry" variant="secondary" size="small" fullWidth={false} onPress={retry} />
        ) : null}
      </View>
      )}

      {listError ? <Text style={styles.error}>{listError}</Text> : null}

      {needsPairing ? (
        <Card>
          <Text style={styles.calloutTitle}>Pair this Mac again</Text>
          <Text style={styles.muted}>
            The Mac no longer accepts this device’s token. Run rustcode remote pair there and
            pair with the new code.
          </Text>
          <Button
            label="Pair again"
            variant="secondary"
            size="small"
            fullWidth={false}
            onPress={() => router.push('/pair')}
          />
        </Card>
      ) : null}
    </View>
  );

  return (
    <View style={styles.root}>
      <Stack.Screen
        options={{
          title: hostName !== undefined && hostName.trim() !== '' ? hostName.trim() : 'Threads',
          headerLargeTitle: true,
        }}
      />
      {searchable ? (
        <Stack.SearchBar
          placeholder="Search threads"
          autoCapitalize="none"
          onChangeText={(event) => setQuery(event.nativeEvent.text)}
          onCancelButtonPress={() => setQuery('')}
        />
      ) : null}
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Menu icon="ellipsis" accessibilityLabel="More">
          <Stack.Toolbar.MenuAction icon="chart.bar" onPress={() => router.push('/stats')}>
            Usage
          </Stack.Toolbar.MenuAction>
          <Stack.Toolbar.MenuAction icon="desktopcomputer" onPress={() => router.push('/hosts')}>
            Macs
          </Stack.Toolbar.MenuAction>
          <Stack.Toolbar.MenuAction icon="qrcode.viewfinder" onPress={() => router.push('/pair')}>
            Pair a Mac
          </Stack.Toolbar.MenuAction>
          <Stack.Toolbar.MenuAction icon="gearshape" onPress={() => router.push('/settings')}>
            Settings
          </Stack.Toolbar.MenuAction>
        </Stack.Toolbar.Menu>
      </Stack.Toolbar>
      <Stack.Toolbar placement="bottom">
        <Stack.Toolbar.SearchBarSlot hidden={!searchable} />
        <Stack.Toolbar.Spacer />
        <Stack.Toolbar.Button
          icon="square.and.pencil"
          accessibilityLabel="New thread"
          disabled={availability !== 'ready'}
          onPress={() => router.push('/new-thread')}
        />
      </Stack.Toolbar>

      <SectionList
        style={styles.list}
        sections={sections}
        keyExtractor={itemKey}
        renderItem={renderRow}
        renderSectionHeader={renderHeading}
        ListHeaderComponent={listHeader}
        stickySectionHeadersEnabled={false}
        ListEmptyComponent={
          needsPairing ? undefined : (
            <ListEmpty
              availability={availability}
              failure={failure}
              query={query}
              shownCount={shownCount}
              everyThreadCount={everyThreadCount}
              onRetry={retry}
              onClearSearch={() => setQuery('')}
            />
          )
        }
        // The list scrolls under the glass bars; UIKit insets it for the large
        // title above and the toolbar below.
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        // The list is long and the rows are cheap: mount a screenful, then keep
        // a window either side so a fast scroll never waits on a blank.
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={9}
        refreshControl={
          <RefreshControl
            refreshing={pullInProgress}
            onRefresh={() => void refresh()}
            tintColor={theme.colors.textMuted}
          />
        }
        showsVerticalScrollIndicator={false}
      />

    </View>
  );
}

/**
 * The heading over one run of rows: a project's name, with a spinner while
 * something under it works and a count of what asks the user; Pinned over the
 * pinned rows; the Settled row at the foot, which folds the shelf. A project
 * drawn alone wears no heading, and the shelf is not a control while a search
 * runs, which has already opened it to reach every match.
 */
function SectionHeading({
  section,
  styles,
  onToggleSettled,
  onToggleProject,
  onNewInProject,
}: {
  section: Section;
  styles: ReturnType<typeof createStyles>;
  /** Folds or opens the shelf; omitted while a search decides it instead. */
  onToggleSettled?: () => void;
  /** Folds or opens a project; omitted while a search opens every one. */
  onToggleProject?: (path: string) => void;
  /** Starts a thread in a project's folder; omitted while offline. */
  onNewInProject?: (path: string) => void;
}) {
  const theme = useTheme();

  if (section.kind === 'settled') {
    const label = `${section.label}, ${section.count} ${section.count === 1 ? 'thread' : 'threads'}`;
    return (
      <Tap
        onPress={onToggleSettled}
        disabled={onToggleSettled === undefined}
        pressedScale={0.98}
        accessibilityRole={onToggleSettled === undefined ? 'header' : 'button'}
        accessibilityState={{ expanded: section.open }}
        accessibilityLabel={label}
        style={({ pressed }) => [styles.shelf, pressed && styles.headingPressed]}>
        <SymbolView
          name="checkmark.circle"
          size={15}
          tintColor={theme.colors.textMuted}
          style={styles.headingSymbol}
        />
        <Text style={styles.shelfLabel} numberOfLines={1}>
          {section.label}
        </Text>
        <Text style={styles.sectionCount}>{section.count}</Text>
        {onToggleSettled === undefined ? null : <Chevron open={section.open} styles={styles} />}
      </Tap>
    );
  }

  if (section.kind === 'pinned') {
    return (
      <View style={styles.heading}>
        <SymbolView name="pin.fill" size={12} tintColor={theme.colors.textMuted} style={styles.pinSymbol} />
        <Text style={styles.sectionLabel} numberOfLines={1} accessibilityRole="header">
          {section.label}
        </Text>
      </View>
    );
  }

  // A lone project is the whole list, and its folder's name above its own rows
  // would name nothing the reader does not already see.
  if (!section.heading) return null;

  const path = section.path ?? '';
  const toggle = onToggleProject === undefined ? undefined : () => onToggleProject(section.folderKey ?? path);
  return (
    <View style={styles.projectHeading}>
      <Tap
        onPress={toggle}
        disabled={toggle === undefined}
        pressedScale={0.98}
        accessibilityRole="button"
        accessibilityState={{ expanded: section.open }}
        accessibilityLabel={`${section.label}, ${section.count} ${section.count === 1 ? 'thread' : 'threads'}`}
        style={({ pressed }) => [styles.projectToggle, pressed && styles.headingPressed]}>
        <ProjectMark name={section.label} size={22} />
        <Text style={styles.projectLabel} numberOfLines={1}>
          {section.label}
        </Text>
        {/* A folded project still says what is hidden under it (the desktop's `HiddenDot`). */}
        {!section.open && section.needs ? <View style={[styles.hiddenDot, styles.needDot]} /> : null}
        {!section.open && !section.needs && section.running ? (
          <View style={[styles.hiddenDot, styles.runDot]} />
        ) : null}
        <Text style={styles.sectionCount}>{section.count}</Text>
        {toggle === undefined ? null : <Chevron open={section.open} styles={styles} />}
      </Tap>
      {onNewInProject !== undefined && path !== '' ? (
        <Tap
          onPress={() => onNewInProject(path)}
          pressedScale={0.9}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`New thread in ${section.label}`}
          style={({ pressed }) => [styles.projectNew, pressed && styles.headingPressed]}>
          <SymbolView name="plus" size={14} weight="semibold" tintColor={theme.colors.textMuted} style={styles.headingSymbol} />
        </Tap>
      ) : null}
    </View>
  );
}

/** A section's fold mark: right when shut, down when open. */
function Chevron({ open, styles }: { open: boolean; styles: ReturnType<typeof createStyles> }) {
  const theme = useTheme();
  return (
    <SymbolView
      name={open ? 'chevron.down' : 'chevron.right'}
      size={11}
      weight="semibold"
      tintColor={theme.colors.textFaint}
      style={styles.chevron}
    />
  );
}

/** What the list says when it has no row to show. */
function ListEmpty({
  availability,
  failure,
  query,
  shownCount,
  everyThreadCount,
  onRetry,
  onClearSearch,
}: {
  availability: ListAvailability;
  failure?: ConnectionFailure;
  query: string;
  /** The rows the search found; 0 when nothing matches. */
  shownCount: number;
  /** The rows the Mac shares, before the search. */
  everyThreadCount: number;
  onRetry: () => void;
  onClearSearch: () => void;
}) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const searching = query.trim() !== '';

  if (searching && shownCount === 0 && everyThreadCount > 0) {
    return (
      <Card>
        <Text style={styles.calloutTitle}>No thread matches “{query.trim()}”</Text>
        <Text style={styles.muted}>
          Search the title, the project or the state, or clear the field to see every thread the
          Mac shares.
        </Text>
        <Button
          label="Clear search"
          variant="secondary"
          size="small"
          fullWidth={false}
          onPress={onClearSearch}
        />
      </Card>
    );
  }
  if (availability === 'loading') {
    return (
      <Card>
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={theme.colors.textMuted} />
          <Text style={styles.muted}>Reaching the Mac…</Text>
        </View>
      </Card>
    );
  }
  if (availability === 'offline') {
    return (
      <Card>
        <Text style={styles.calloutTitle}>Not connected</Text>
        <Text style={styles.muted}>{failureMessage(failure)}</Text>
        <Button label="Retry" variant="secondary" size="small" fullWidth={false} onPress={onRetry} />
      </Card>
    );
  }
  return (
    <Card>
      <Text style={styles.calloutTitle}>No threads shared</Text>
      <Text style={styles.muted}>
        On the Mac, run /remote in the RustCode terminal whose thread you want to reach.
      </Text>
    </Card>
  );
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    error: { ...typography.sub, color: colors.danger, paddingHorizontal: spacing.three },
    loading: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.bg,
    },
    root: { flex: 1, backgroundColor: colors.bg },
    listHeader: { gap: spacing.two, paddingBottom: spacing.one },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      minHeight: 20,
    },
    // The connection reads as one floating glass capsule, the way T3 Code
    // shows which environment the list belongs to.
    statusGlass: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      flexShrink: 1,
      paddingVertical: spacing.one + spacing.half,
      paddingLeft: spacing.two,
      paddingRight: spacing.three,
      borderRadius: radii.full,
    },
    statusHost: { ...typography.sub, color: colors.textMuted, flexShrink: 1 },
    pressed: { opacity: 0.6 },
    list: { flex: 1 },
    content: { paddingHorizontal: spacing.three, paddingTop: spacing.two, paddingBottom: spacing.eight, gap: spacing.half },
    heading: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.one + spacing.half,
      minHeight: 28,
      paddingHorizontal: spacing.two,
      paddingTop: spacing.three,
      paddingBottom: spacing.one,
    },
    sectionLabel: {
      ...typography.sub,
      color: colors.textMuted,
      fontWeight: '600',
    },
    pinSymbol: { width: 12, height: 12 },
    projectHeading: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.one,
      marginTop: spacing.three,
    },
    projectToggle: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two + spacing.half,
      minHeight: 40,
      paddingHorizontal: spacing.two,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
    },
    projectNew: {
      width: 36,
      height: 36,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radii.full,
    },
    headingPressed: { backgroundColor: colors.fill },
    headingSymbol: { width: 16, height: 16 },
    projectLabel: { fontSize: 15, lineHeight: 20, color: colors.text, fontWeight: '600', flex: 1 },
    sectionCount: { ...typography.sub, color: colors.textFaint, fontVariant: ['tabular-nums'] },
    chevron: { width: 12, height: 12 },
    hiddenDot: { width: 7, height: 7, borderRadius: 3.5 },
    needDot: { backgroundColor: colors.warning },
    runDot: { backgroundColor: colors.accent },
    shelf: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two + spacing.half,
      minHeight: 44,
      marginTop: spacing.four,
      paddingHorizontal: spacing.three,
      backgroundColor: colors.fillSubtle,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
    },
    shelfLabel: { fontSize: 15, lineHeight: 20, color: colors.textMuted, fontWeight: '600', flex: 1 },
    loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    calloutTitle: { ...typography.title3, color: colors.text, fontWeight: '600' },
    muted: { ...typography.callout, color: colors.textMuted },
  });
}
