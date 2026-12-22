import { describe, it, expect } from 'bun:test';
import { cursorDisplayScale, scaledCursorGeometry } from '../../novnc/cursor-scale.mjs';

describe('cursor display scaling', () => {
  it('computes the logical-to-physical scale for Retina and non-Retina layouts', () => {
    expect(cursorDisplayScale(3456, 2234, 1728, 1117)).toBe(0.5);
    expect(cursorDisplayScale(3456, 2234, 864, 558.5)).toBe(0.25);
    expect(cursorDisplayScale(0, 0, 0, 0)).toBe(1);
  });

  it('scales cursor geometry including the hotspot with strict deep equality', () => {
    expect(scaledCursorGeometry(32, 48, 7, 11, 0.5)).toStrictEqual({
      width: 16,
      height: 24,
      hotX: 4,
      hotY: 6,
    });
    expect(scaledCursorGeometry(1, 1, 0, 0, 0.1)).toStrictEqual({
      width: 1,
      height: 1,
      hotX: 0,
      hotY: 0,
    });
  });
});
