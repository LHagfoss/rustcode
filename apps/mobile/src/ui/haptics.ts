/**
 * The app's haptics, named by what happened rather than by the engine's
 * strength, so every control that means the same thing feels the same.
 *
 * Every call is fire-and-forget: a device without a Taptic Engine, the web or
 * a simulator answers with a rejected promise, and a missing tap must never
 * become an error on screen.
 */
import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

export type HapticKind =
  /** A tap that opens, picks or toggles something. */
  | 'selection'
  /** A primary action: send, start, connect. */
  | 'impact'
  /** A long press that opened a menu or a sheet. */
  | 'press'
  | 'success'
  | 'warning'
  | 'error';

const ENABLED = Platform.OS === 'ios' || Platform.OS === 'android';

export function haptic(kind: HapticKind = 'selection'): void {
  if (!ENABLED) return;
  let pending: Promise<void>;
  switch (kind) {
    case 'impact':
      pending = Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      break;
    case 'press':
      pending = Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      break;
    case 'success':
      pending = Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      break;
    case 'warning':
      pending = Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      break;
    case 'error':
      pending = Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      break;
    case 'selection':
    default:
      pending = Haptics.selectionAsync();
      break;
  }
  pending.catch(() => undefined);
}
