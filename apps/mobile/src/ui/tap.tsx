/**
 * The one pressable every control is built on: it springs down a step while a
 * finger is on it, takes a pressed fill or opacity from its caller, and plays a
 * haptic when the press lands. A long press plays a firmer one, the way a
 * native context menu does.
 *
 * Reduced motion keeps the pressed style and the haptic but drops the scale.
 */
import { useCallback, useState } from 'react';
import {
  type GestureResponderEvent,
  Pressable,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';

import { haptic, type HapticKind } from './haptics';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/** A press is quick and firm; the release settles without overshooting much. */
const SPRING = { damping: 22, stiffness: 420, mass: 0.6 } as const;

export interface TapProps extends Omit<PressableProps, 'style' | 'children'> {
  children?: PressableProps['children'];
  style?: StyleProp<ViewStyle> | ((state: { pressed: boolean }) => StyleProp<ViewStyle>);
  /** What a tap feels like; `false` for none (a row inside a scrolling list that only navigates still wants `selection`). */
  haptic?: HapticKind | false;
  /** What a long press feels like. */
  longPressHaptic?: HapticKind | false;
  /** How far it shrinks while pressed; 1 keeps it still. */
  pressedScale?: number;
}

export function Tap({
    children,
    style,
    haptic: tapHaptic = 'selection',
    longPressHaptic = 'press',
    pressedScale = 0.97,
    onPress,
    onLongPress,
    onPressIn,
    onPressOut,
    disabled,
  ...rest
}: TapProps) {
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const [pressed, setPressed] = useState(false);
  const animated = useAnimatedStyle(() => ({ transform: [{ scale: scale.get() }] }));

  const pressIn = useCallback(
    (event: GestureResponderEvent) => {
      setPressed(true);
      if (!reduced && pressedScale !== 1) scale.set(withSpring(pressedScale, SPRING));
      onPressIn?.(event);
    },
    [reduced, pressedScale, scale, onPressIn],
  );
  const pressOut = useCallback(
    (event: GestureResponderEvent) => {
      setPressed(false);
      scale.set(withSpring(1, SPRING));
      onPressOut?.(event);
    },
    [scale, onPressOut],
  );
  const press = useCallback(
    (event: GestureResponderEvent) => {
      if (tapHaptic) haptic(tapHaptic);
      onPress?.(event);
    },
    [tapHaptic, onPress],
  );
  const longPress = useCallback(
    (event: GestureResponderEvent) => {
      if (longPressHaptic) haptic(longPressHaptic);
      onLongPress?.(event);
    },
    [longPressHaptic, onLongPress],
  );

  const resolved = typeof style === 'function' ? style({ pressed }) : style;

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPress={onPress ? press : undefined}
      onLongPress={onLongPress ? longPress : undefined}
      onPressIn={pressIn}
      onPressOut={pressOut}
      style={[resolved, animated]}>
      {typeof children === 'function' ? children({ pressed }) : children}
    </AnimatedPressable>
  );
}
