/**
 * A thread's uncommitted changes, as a native sheet over the thread.
 *
 * The answer is a snapshot (`get_changes`), not a subscription, so the sheet
 * asks again every time it opens and when its refresh is tapped. A host that
 * does not advertise `session_changes` never shows the button that opens it.
 */
import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';

import { connection } from '@/connection/app-connection';
import { changesView, type ChangesView } from '@/features/thread/changes';
import { ChangesPanel } from '@/features/thread/changes-sheet';
import { actionErrorMessage } from '@/features/thread/errors';

export default function ChangesSheetRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const threadId = typeof id === 'string' ? id : '';
  const [view, setView] = useState<ChangesView | undefined>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>();

  /** Asks the Mac once; every state change lands when its answer does. */
  const fetchChanges = useCallback(
    () =>
      connection.getChanges(threadId).then(
        (response) => {
          if (response.result.type === 'changes') {
            setView(changesView(response.result));
            setError(undefined);
          } else {
            setError('The Mac did not answer with a changes snapshot. Try again.');
          }
          setLoading(false);
        },
        (failure: unknown) => {
          setError(actionErrorMessage(failure));
          setLoading(false);
        },
      ),
    [threadId],
  );

  // The first read, as the sheet opens: the spinner is on from the start.
  useEffect(() => {
    if (threadId !== '') void fetchChanges();
  }, [threadId, fetchChanges]);

  const load = useCallback(() => {
    setLoading(true);
    void fetchChanges();
  }, [fetchChanges]);

  return (
    <ChangesPanel
      {...(view === undefined ? {} : { view })}
      loading={loading}
      {...(error === undefined ? {} : { error })}
      onRefresh={() => void load()}
    />
  );
}
