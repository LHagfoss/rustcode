/**
 * A project's mark, as the desktop sidebar draws it (`ui/ProjectMark.tsx`):
 * its initials in a small rounded square, tinted from its name so two projects
 * are told apart before either is read. The initials and the tint are the
 * desktop's own rules (`projectInitials`, `projectTint` in `@/features/thread-list/project-mark`).
 */
import { memo } from 'react';
import { Text, View } from 'react-native';

import { projectInitials, projectTintIndex } from '@/features/thread-list/project-mark';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';

function tint(theme: Theme, index: number): { fill: string; ink: string } {
  const { colors } = theme;
  switch (index) {
    case 0:
      return { fill: `${colors.accent}26`, ink: colors.accent };
    case 1:
      return { fill: `${colors.success}26`, ink: colors.success };
    case 2:
      return { fill: `${colors.warning}26`, ink: colors.warning };
    case 3:
      return { fill: `${colors.danger}26`, ink: colors.danger };
    default:
      return { fill: colors.fillStrong, ink: colors.textMuted };
  }
}

export const ProjectMark = memo(function ProjectMark({
  name,
  size = 20,
}: {
  name: string;
  size?: number;
}) {
  const theme = useTheme();
  const { fill, ink } = tint(theme, projectTintIndex(name));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        borderCurve: 'continuous',
        backgroundColor: fill,
        alignItems: 'center',
        justifyContent: 'center',
      }}>
      <Text
        style={{
          color: ink,
          fontSize: Math.max(8, Math.round(size * 0.42)),
          fontWeight: '700',
          letterSpacing: -0.2,
        }}>
        {projectInitials(name)}
      </Text>
    </View>
  );
});
