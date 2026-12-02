/**
 * One thread, on the phone: its transcript, what it is waiting on, and the
 * composer. Everything the screen knows comes from the connection manager; the
 * route only attaches on mount, drops the subscription on the way out, and
 * hands the user's actions to it.
 */
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { connection, useConnection } from '@/connection/app-connection';
import type { ComposerMode } from '@/features/thread/composer';
import { ComposerBar } from '@/features/thread/composer-bar';
import { actionErrorMessage } from '@/features/thread/errors';
import { ApprovalCard, QuestionCard } from '@/features/thread/pending-cards';
import { ThreadTitle } from '@/features/thread/thread-header';
import { TranscriptList } from '@/features/thread/transcript';
import {
  type HeldTurn,
  buildTranscriptRows,
  headerStatus,
  heldTurnMissing,
  nextHeldTurn,
  projectLabel,
} from '@/features/thread/view-model';
import type { ApprovalChoice, QuestionAnswer } from '@/remote/protocol';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button } from '@/ui';

export default function ThreadScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{
    id?: string | string[];
    notice?: string | string[];
    draft?: string | string[];
  }>();
  const threadId = typeof params.id === 'string' ? params.id : '';
  // A thread whose first prompt did not reach the Mac: the new-thread screen
  // opened it with the reason and the text it could not send.
  const [notice, setNotice] = useState(
    typeof params.notice === 'string' ? params.notice : undefined,
  );
  const draft = typeof params.draft === 'string' ? params.draft : undefined;

  const phase = useConnection((state) => state.phase);
  const attached = useConnection((state) => state.attached);
  const attachError = useConnection((state) => state.attachError);
  const droppedThreadId = useConnection((state) => state.droppedThreadId);
  const listed = useConnection((state) => state.threads.threads);
  const capabilities = useConnection((state) => state.capabilities);

  const onScreen = attached && attached.threadId === threadId ? attached : undefined;
  const info = onScreen?.thread ?? listed.find((entry) => entry.threadId === threadId);
  const live = onScreen?.live ?? null;
  // The host answered `not_found`: it shares no thread under this id any more.
  // Until it does, an attachment in flight is not evidence that it is gone.
  const dropped = phase === 'ready' && droppedThreadId === threadId;
  const canDismissQuestion = onScreen?.capabilities.includes('cancel_question') ?? false;

  const [held, setHeld] = useState<HeldTurn | null>(null);
  /** The attached state `held` was last derived from. */
  const [heldFor, setHeldFor] = useState<typeof onScreen>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // `onEndReached` can fire again before the state below commits.
  const loadingOlderRef = useRef(false);
  /** The last held turn whose tail was asked for, so it is asked for once. */
  const tailRequested = useRef<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>();
  /** The floating dock's height: the transcript keeps its newest row above it. */
  const [dockHeight, setDockHeight] = useState(0);

  // The Mac's uncommitted changes, read when the sheet opens. A host without
  // the `session_changes` capability gets no button, so nothing is asked of it.
  const router = useRouter();
  const canSeeChanges = onScreen !== undefined && capabilities.includes('session_changes');

  // Attach on mount, drop the subscription on the way out: the host keeps
  // sharing the thread, but this phone stops receiving its events.
  useEffect(() => {
    if (threadId === '') return;
    void connection.selectThread(threadId);
    return () => {
      void connection.detachThread();
    };
  }, [threadId]);

  // `text_delta` has no message id and the transcript only changes with a
  // snapshot, so the streamed answer is held locally until one arrives. The
  // held turn is derived from each attached state as it arrives, during render
  // rather than in an effect, so the rows never draw a stale one.
  if (heldFor !== onScreen) {
    setHeldFor(onScreen);
    setHeld((previous) => (onScreen ? nextHeldTurn(previous, onScreen) : null));
  }

  const rows = useMemo(
    () => (onScreen ? buildTranscriptRows(onScreen, { heldTurn: held }) : []),
    [onScreen, held],
  );

  // The answer the app streamed has no message id until the transcript carries
  // it, so the tail is read again once the turn ends; the held text is dropped
  // as soon as that page holds the same answer (`nextHeldTurn`).
  useEffect(() => {
    if (!onScreen || !heldTurnMissing(onScreen, held)) return;
    const key = `${onScreen.threadId}:${held?.turnId ?? ''}`;
    if (tailRequested.current === key) return;
    tailRequested.current = key;
    void connection.refreshTail(threadId).catch(() => undefined);
  }, [onScreen, held, threadId]);

  const loadOlder = useCallback(() => {
    const state = connection.state.attached;
    if (
      loadingOlderRef.current ||
      !state ||
      state.threadId !== threadId ||
      state.historyCursor === undefined
    ) {
      return;
    }
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setError(undefined);
    void connection
      .getHistory(state.historyCursor)
      .catch((failure: unknown) => setError(actionErrorMessage(failure)))
      .finally(() => {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      });
  }, [threadId]);

  const retryAttach = useCallback(() => {
    setError(undefined);
    void connection.selectThread(threadId);
  }, [threadId]);

  const resolveApproval = useCallback(
    async (choice: ApprovalChoice) => {
      const batch = connection.state.attached?.pendingApproval;
      if (!batch) throw new Error('That approval is no longer pending.');
      await connection.resolveApproval(threadId, batch.batchId, choice);
    },
    [threadId],
  );

  const answerQuestion = useCallback(
    async (answer: QuestionAnswer) => {
      await connection.answerQuestion(threadId, answer);
    },
    [threadId],
  );

  const dismissQuestion = useCallback(async () => {
    await connection.cancelQuestion(threadId);
  }, [threadId]);

  const send = useCallback(
    async (text: string, mode: ComposerMode) => {
      await connection.submitPrompt(threadId, text, mode);
    },
    [threadId],
  );

  const stop = useCallback(async () => {
    await connection.cancelTurn(threadId);
  }, [threadId]);

  const openChanges = useCallback(() => {
    // The sheet slides over the transcript, so the keyboard has no reason to stay.
    Keyboard.dismiss();
    router.push({ pathname: '/changes/[id]', params: { id: threadId } });
  }, [router, threadId]);

  const status = headerStatus({
    phase,
    closed: onScreen?.closed ?? null,
    live: live !== null,
    attention: {
      approval: Boolean(onScreen?.pendingApproval || info?.attention.approval),
      question: Boolean(onScreen?.pendingQuestion || info?.attention.question),
    },
    ...(attachError === undefined ? {} : { attachError }),
    ...(info === undefined ? {} : { thread: info }),
    ...(onScreen?.lastTurn === undefined ? {} : { lastTurn: onScreen.lastTurn }),
  });

  const empty = (
    <View style={styles.empty}>
      {!onScreen && !attachError && !dropped && phase !== 'failed' ? (
        <ActivityIndicator size="small" color={theme.colors.textMuted} />
      ) : null}
      <Text style={styles.emptyTitle}>
        {emptyTitle(Boolean(onScreen), Boolean(attachError), dropped)}
      </Text>
      <Text style={styles.emptyBody}>{emptyBody(Boolean(onScreen), dropped)}</Text>
    </View>
  );

  return (
    <View style={styles.root}>
      <Stack.Screen
        options={{
          // An inverted transcript cannot take UIKit's automatic insets, so the
          // bar stays solid here; its buttons are still the system's glass.
          headerTransparent: false,
          headerStyle: { backgroundColor: theme.colors.bg },
          headerTitle: () => (
            <ThreadTitle
              title={info?.title ?? ''}
              project={projectLabel(info?.workspace)}
              status={status}
            />
          ),
        }}
      />
      {canSeeChanges ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            icon="plus.forwardslash.minus"
            accessibilityLabel="Changes on the Mac"
            onPress={openChanges}
          />
        </Stack.Toolbar>
      ) : null}

      <KeyboardAvoidingView
        style={styles.body}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        {notice ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText} numberOfLines={3}>
              {notice}
            </Text>
            <Button
              label="Dismiss"
              variant="ghost"
              size="small"
              fullWidth={false}
              onPress={() => setNotice(undefined)}
            />
          </View>
        ) : null}

        {attachError ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText} numberOfLines={3}>
              {actionErrorMessage(attachError)}
            </Text>
            <Button
              label="Try again"
              variant="secondary"
              size="small"
              fullWidth={false}
              onPress={retryAttach}
            />
          </View>
        ) : null}

        <TranscriptList
          rows={rows}
          hasOlder={Boolean(onScreen?.historyCursor)}
          loadingOlder={loadingOlder}
          onLoadOlder={loadOlder}
          empty={empty}
          bottomInset={dockHeight}
        />

        <View
          style={styles.dock}
          pointerEvents="box-none"
          onLayout={(event) => setDockHeight(event.nativeEvent.layout.height)}>
          {error || onScreen?.pendingApproval || onScreen?.pendingQuestion ? (
            <View style={styles.dockCards}>
              {error ? (
                <Text style={styles.dockError} numberOfLines={3}>
                  {error}
                </Text>
              ) : null}

              {onScreen?.pendingApproval ? (
                <ApprovalCard
                  key={onScreen.pendingApproval.batchId}
                  approval={onScreen.pendingApproval}
                  onResolve={resolveApproval}
                />
              ) : null}

              {onScreen?.pendingQuestion ? (
                <QuestionCard
                  key={onScreen.pendingQuestion.questionId}
                  question={onScreen.pendingQuestion}
                  onAnswer={answerQuestion}
                  canDismiss={canDismissQuestion}
                  onDismiss={dismissQuestion}
                />
              ) : null}
            </View>
          ) : null}

          <ComposerBar
            connected={phase === 'ready' && !onScreen?.closed}
            live={live !== null}
            canSteer={live?.canSteer ?? false}
            onSend={send}
            onStop={stop}
            initialText={draft}
            bottomInset={insets.bottom}
          />
        </View>
      </KeyboardAvoidingView>


    </View>
  );
}

function emptyTitle(attached: boolean, failed: boolean, dropped: boolean): string {
  if (attached) return 'Nothing here yet';
  if (failed) return 'Could not attach';
  if (dropped) return 'This thread is no longer shared';
  return 'Attaching to the thread';
}

function emptyBody(attached: boolean, dropped: boolean): string {
  if (attached) return 'Send a prompt below to start a turn on the Mac.';
  if (dropped) return 'Run /remote in its terminal on the Mac to share it again.';
  return 'The Mac has to share this thread before its conversation can appear here.';
}

function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    body: { flex: 1 },
    banner: {
      marginHorizontal: spacing.four,
      marginBottom: spacing.two,
      padding: spacing.three,
      gap: spacing.two,
      alignItems: 'flex-start',
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: theme.radii.lg,
    },
    bannerText: { ...typography.sub, color: colors.danger },
    // The dock floats: the transcript scrolls on under the glass composer.
    dock: { position: 'absolute', left: 0, right: 0, bottom: 0 },
    dockCards: {
      gap: spacing.two,
      paddingHorizontal: spacing.four,
      paddingTop: spacing.two,
    },
    dockError: { ...typography.sub, color: colors.danger },
    empty: { alignItems: 'center', gap: spacing.one },
    emptyTitle: { ...typography.body, color: colors.text, fontWeight: '600' },
    emptyBody: { ...typography.sub, color: colors.textMuted, textAlign: 'center' },
  });
}
