/**
 * Opening a thread from anywhere on the list (a row, its actions sheet): a
 * thread the Mac already shares opens at once; a saved one is resumed first,
 * so the thread screen finds something to attach to. Which thread is opening
 * and the last failure are shared, so the row shows the spinner whichever
 * surface asked.
 */
import { useRouter } from 'expo-router';
import { useCallback } from 'react';
import { create } from 'zustand';

import { connection, useConnection } from '@/connection/app-connection';
import { haptic } from '@/ui/haptics';

interface OpeningState {
  openingThreadId?: string;
  error?: string;
  setError: (error?: string) => void;
}

export const useOpening = create<OpeningState>((set) => ({
  setError: (error) => set({ error }),
}));

export function useOpenThread(): (threadId: string) => Promise<void> {
  const router = useRouter();
  const shared = useConnection((state) => state.threads.threads);
  return useCallback(
    async (threadId: string) => {
      const live = shared.some((thread) => thread.threadId === threadId);
      if (!live) {
        useOpening.setState({ openingThreadId: threadId, error: undefined });
        try {
          await connection.resumeThread(threadId);
        } catch (error) {
          haptic('error');
          useOpening.setState({
            openingThreadId: undefined,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        useOpening.setState({ openingThreadId: undefined });
      }
      router.push(`/thread/${threadId}`);
    },
    [shared, router],
  );
}
