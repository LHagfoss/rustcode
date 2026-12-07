/**
 * Starting a thread from the phone: pick a folder on the Mac, optionally type
 * the first prompt, then let the Mac start it.
 *
 * The gateway only lists and accepts folders inside the host user's home or a
 * `roots` entry in its `config.toml`, and refuses anything else with a message
 * saying why; that message is what the screen shows, because the phone cannot
 * know the Mac's roots. The picker descends one level at a time, so a path the
 * user cannot reach never has to be typed.
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';

import { connection, useConnection } from '@/connection/app-connection';
import { folderSections } from '@/features/new-thread/folders';
import {
  createOptionsOffered,
  createdThreadRoute,
  firstPrompt,
  newThreadMessage,
  newThreadOptions,
} from '@/features/new-thread/new-thread';
import { breadcrumb, sortFolders } from '@/features/paths';
import type { DirectoryListing } from '@/remote/protocol';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, Screen, SectionLabel, TextField, haptic, Tap } from '@/ui';

/** One answer of the host: a folder to show, or why there is none. */
interface ListingOutcome {
  listing?: DirectoryListing;
  error?: string;
}

async function readListing(path?: string): Promise<ListingOutcome> {
  try {
    const response = await connection.listDirectories(path);
    if (response.result.type !== 'directories') {
      return { error: 'The Mac did not answer with a folder listing. Try again.' };
    }
    return { listing: response.result };
  } catch (failure) {
    return { error: newThreadMessage(failure) };
  }
}

export default function NewThreadScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const router = useRouter();
  /** A project heading's `+` opens the picker in that project's folder. */
  const { path: startPath } = useLocalSearchParams<{ path?: string }>();
  const initialPath = typeof startPath === 'string' && startPath !== '' ? startPath : undefined;

  const [listing, setListing] = useState<DirectoryListing | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);
  /** The optional harness and model: only offered by a host that asks for them. */
  const [harness, setHarness] = useState('');
  const [model, setModel] = useState('');
  const capabilities = useConnection((state) => state.capabilities);
  const shared = useConnection((state) => state.threads.threads);
  const optionsOffered = useMemo(() => createOptionsOffered(capabilities), [capabilities]);
  /** Only the newest listing may land: a slow answer must not undo a tap. */
  const listingRequest = useRef(0);

  /**
   * Applies one answer, unless a newer request took over in the meantime. The
   * spinner only stops when the newest request is the one that answered.
   */
  const settle = useCallback((request: number, outcome: ListingOutcome) => {
    if (request !== listingRequest.current) return;
    if (outcome.listing) setListing(outcome.listing);
    setError(outcome.error);
    setLoading(false);
  }, []);

  // The home folder, once the screen opens. The spinner is on from the start,
  // so this load has no state to set before its answer arrives.
  useEffect(() => {
    const request = listingRequest.current + 1;
    listingRequest.current = request;
    void readListing(initialPath).then((outcome) => {
      // A project's folder the Mac no longer lists falls back to the home folder.
      if (outcome.error !== undefined && initialPath !== undefined) {
        void readListing().then((home) => settle(request, home));
        return;
      }
      settle(request, outcome);
    });
  }, [settle, initialPath]);

  /** A tap: shows the spinner, then one listing, and only then takes it down. */
  const open = useCallback(
    (path?: string) => {
      const request = listingRequest.current + 1;
      listingRequest.current = request;
      setLoading(true);
      void readListing(path).then((outcome) => settle(request, outcome));
    },
    [settle],
  );

  const create = useCallback(async () => {
    if (!listing) return;
    setCreating(true);
    setError(undefined);
    try {
      const sent = firstPrompt(prompt);
      const created = await connection.createThread(
        listing.path,
        sent,
        newThreadOptions(optionsOffered, { harness, model }),
      );
      // The host made the thread; a first prompt that did not reach it is
      // shown there, with its text back in the composer.
      haptic('success');
      router.back();
      router.push(createdThreadRoute(created, sent));
    } catch (failure) {
      setError(newThreadMessage(failure));
    } finally {
      setCreating(false);
    }
  }, [listing, prompt, router, optionsOffered, harness, model]);

  const folders = useMemo(() => sortFolders(listing?.directories ?? []), [listing]);
  // The folders the Mac already runs threads in lead, the way the desktop's
  // sidebar groups by project; the rest of this level follows.
  const workspacePaths = useMemo(
    () =>
      shared
        .map((thread) => thread.workspace ?? '')
        .filter((path) => path.trim() !== ''),
    [shared],
  );
  const sections = useMemo(
    () => folderSections(folders, workspacePaths),
    [folders, workspacePaths],
  );
  const crumbs = useMemo(() => breadcrumb(listing?.path ?? ''), [listing]);
  const canCreate = listing !== undefined && !loading && !creating;

  return (
    <Screen
      sheet
      title="New thread"
      subtitle="Pick the folder the thread runs in on the Mac."
      footer={
        <Button
          label="Use this folder"
          loading={creating}
          disabled={!canCreate}
          onPress={() => void create()}
        />
      }>
      <Card>
        <SectionLabel>Folder</SectionLabel>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={styles.crumbs}>
            {crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1;
              return (
                <View key={crumb.path} style={styles.crumb}>
                  <Tap
                    onPress={() => void open(crumb.path)}
                    disabled={loading || creating || last}
                    accessibilityRole="button"
                    accessibilityLabel={`Open ${crumb.path}`}
                    hitSlop={6}>
                    <Text style={[styles.crumbLabel, last && styles.crumbCurrent]}>
                      {crumb.name}
                    </Text>
                  </Tap>
                  {last ? null : <Text style={styles.crumbSeparator}>/</Text>}
                </View>
              );
            })}
          </View>
        </ScrollView>
        <Text style={styles.path} numberOfLines={2}>
          {listing?.path ?? 'Loading…'}
        </Text>
        {listing?.parent ? (
          <Button
            label="Up one folder"
            variant="ghost"
            size="small"
            fullWidth={false}
            disabled={loading}
            onPress={() => void open(listing.parent)}
          />
        ) : null}
      </Card>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <Card>
        <SectionLabel>Folders</SectionLabel>
        {loading ? (
          <ActivityIndicator color={theme.colors.textMuted} />
        ) : folders.length === 0 ? (
          <Text style={styles.muted}>No folders here.</Text>
        ) : (
          // One list inside the card, divided by hairlines, not a card per row.
          <View>
            {sections.map((section, sectionIndex) => (
              <View key={section.key}>
                {sections.length > 1 || section.key === 'projects' ? (
                  <Text style={[styles.sectionTitle, sectionIndex === 0 && styles.firstSection]}>
                    {section.title}
                  </Text>
                ) : null}
                {section.folders.map((folder, index) => (
                  <Tap
                    key={folder.path}
                    onPress={() => void open(folder.path)}
                    disabled={creating}
                    accessibilityRole="button"
                    accessibilityLabel={`Open ${folder.name}`}
                    style={({ pressed }) => [
                      styles.folder,
                      index > 0 && styles.folderDivider,
                      pressed && styles.pressed,
                    ]}>
                    <Text style={styles.folderName} numberOfLines={1}>
                      {folder.name}
                    </Text>
                    <Text style={styles.chevron}>›</Text>
                  </Tap>
                ))}
              </View>
            ))}
          </View>
        )}
        {listing?.truncated ? (
          <Text style={styles.muted}>
            The Mac listed only the first folders here. Open one to narrow it down.
          </Text>
        ) : null}
      </Card>

      {optionsOffered ? (
        <Card>
          <SectionLabel>Harness and model (optional)</SectionLabel>
          <TextField
            label="Harness"
            value={harness}
            onChangeText={setHarness}
            placeholder="The Mac’s default"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!creating}
            hint="Leave it empty to run the harness the Mac calls its default."
          />
          <TextField
            label="Model"
            value={model}
            onChangeText={setModel}
            placeholder="The harness’s default"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!creating && harness.trim() !== ''}
            hint={
              harness.trim() === ''
                ? 'Enter a harness first: a model name belongs to one.'
                : 'A name the Mac knows; it refuses one it does not.'
            }
          />
        </Card>
      ) : null}

      <Card>
        <TextField
          label="First prompt (optional)"
          value={prompt}
          onChangeText={setPrompt}
          placeholder="What should this thread do?"
          multiline
          editable={!creating}
          hint="Sent to the Mac once the thread exists."
        />
      </Card>
    </Screen>
  );
}

function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    crumbs: { flexDirection: 'row', alignItems: 'center', gap: spacing.one },
    crumb: { flexDirection: 'row', alignItems: 'center', gap: spacing.one },
    crumbLabel: { ...typography.callout, color: colors.textMuted },
    crumbCurrent: { color: colors.text, fontWeight: '600' },
    crumbSeparator: { ...typography.callout, color: colors.textFaint },
    path: { ...typography.sub, color: colors.textFaint },
    error: { ...typography.callout, color: colors.danger },
    muted: { ...typography.callout, color: colors.textMuted },
    folder: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.two,
      paddingHorizontal: spacing.one,
      paddingVertical: spacing.two,
    },
    folderDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    pressed: { opacity: 0.62 },
    folderName: { ...typography.body, color: colors.text, flexShrink: 1 },
    chevron: { ...typography.body, color: colors.textFaint },
    sectionTitle: {
      ...typography.caption,
      color: colors.textMuted,
      textTransform: 'uppercase',
      letterSpacing: 0.4,
      paddingTop: spacing.three,
      paddingBottom: spacing.one,
    },
    firstSection: { paddingTop: spacing.one },
  });
}
