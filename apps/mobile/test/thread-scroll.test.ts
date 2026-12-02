import { describe, expect, it } from 'vitest';
import { followsNewest } from '@/features/thread/scroll';

describe('inverted transcript following', () => {
  it('follows at the newest message, including iOS overscroll', () => {
    expect(followsNewest(0)).toBe(true);
    expect(followsNewest(-30)).toBe(true);
    expect(followsNewest(24)).toBe(true);
  });
  it('lets readers stay in older history until they return to the bottom', () => {
    expect(followsNewest(200)).toBe(false);
    expect(followsNewest(1200)).toBe(false);
    expect(followsNewest(0)).toBe(true);
  });
});
