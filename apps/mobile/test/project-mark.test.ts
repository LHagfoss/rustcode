import { describe, expect, it } from 'vitest';

import {
  PROJECT_TINTS,
  projectInitials,
  projectTintIndex,
} from '../src/features/thread-list/project-mark';

describe('project marks', () => {
  it('takes the desktop initials', () => {
    expect(projectInitials('Rust Code')).toBe('RC');
    expect(projectInitials('rustcode')).toBe('RE');
    expect(projectInitials('rustcode-mobile')).toBe('RM');
    expect(projectInitials('ab')).toBe('AB');
    expect(projectInitials('')).toBe('?');
  });

  it('picks the same tint for the same name', () => {
    const index = projectTintIndex('rustcode');
    expect(index).toBe(projectTintIndex('rustcode'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(PROJECT_TINTS);
  });
});
