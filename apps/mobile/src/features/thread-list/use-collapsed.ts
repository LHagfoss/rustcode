/**
 * The projects the user folded shut on the home list, kept across launches the
 * way the desktop sidebar keeps its open sections. Only workspace paths are
 * stored, in AsyncStorage: nothing here is a secret.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

const KEY = 'rustcode.threadList.collapsedProjects';

interface CollapsedState {
  collapsed: ReadonlySet<string>;
  loaded: boolean;
  toggle: (project: string) => void;
  load: () => Promise<void>;
}

export const useCollapsedProjects = create<CollapsedState>((set, get) => ({
  collapsed: new Set(),
  loaded: false,
  toggle: (project) => {
    const next = new Set(get().collapsed);
    if (next.has(project)) next.delete(project);
    else next.add(project);
    set({ collapsed: next });
    AsyncStorage.setItem(KEY, JSON.stringify([...next])).catch(() => undefined);
  },
  load: async () => {
    if (get().loaded) return;
    try {
      const raw = await AsyncStorage.getItem(KEY);
      const parsed: unknown = raw === null ? [] : JSON.parse(raw);
      const paths = Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === 'string')
        : [];
      set({ collapsed: new Set(paths), loaded: true });
    } catch {
      set({ loaded: true });
    }
  },
}));
