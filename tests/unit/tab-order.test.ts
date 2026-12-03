import { describe, expect, it } from 'vitest';
import { reorderTabs } from '../../src/renderer/src/lib/sessions';

// The tab strip in the order it renders: numbers are positions in this array.
const tabs = ['a', 'b', 'c', 'd'];

describe('reorderTabs', () => {
  it('carries a tab forward and keeps the rest in order', () => {
    expect(reorderTabs(tabs, 'a', 2)).toEqual(['b', 'c', 'a', 'd']);
  });

  it('carries a tab back', () => {
    expect(reorderTabs(tabs, 'd', 0)).toEqual(['d', 'a', 'b', 'c']);
  });

  it('lands a tab at the end of the strip', () => {
    expect(reorderTabs(tabs, 'a', 3)).toEqual(['b', 'c', 'd', 'a']);
  });

  it('leaves the order alone when the slot did not change', () => {
    expect(reorderTabs(tabs, 'c', 2)).toEqual(tabs);
  });

  it('clamps a target outside the list', () => {
    expect(reorderTabs(tabs, 'b', 9)).toEqual(['a', 'c', 'd', 'b']);
    expect(reorderTabs(tabs, 'b', -4)).toEqual(['b', 'a', 'c', 'd']);
  });

  it('never invents a tab that is not in the strip', () => {
    expect(reorderTabs(tabs, 'z', 0)).toEqual(tabs);
  });

  it('handles the strip with a single tab', () => {
    expect(reorderTabs(['a'], 'a', 0)).toEqual(['a']);
  });

  it('does not touch the array it was given', () => {
    const given = ['a', 'b', 'c'];
    reorderTabs(given, 'a', 2);
    expect(given).toEqual(['a', 'b', 'c']);
  });
});
