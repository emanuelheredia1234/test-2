import { describe, expect, it } from 'vitest';
import { clientToViewport, containRect, viewportPerClientPx, viewportToPercent, wheelDeltaPx } from './coords';
import { clampZoom, MAX_ZOOM, NO_ZOOM, pinchZoom } from './zoom';

const viewport = { width: 1280, height: 800 };

describe('containRect', () => {
  it('letterboxes a wide frame in a tall box (bars top and bottom)', () => {
    const r = containRect({ left: 10, top: 20, width: 390, height: 600 }, viewport);
    expect(r.width).toBeCloseTo(390);
    expect(r.height).toBeCloseTo(243.75);
    expect(r.left).toBeCloseTo(10);
    expect(r.top).toBeCloseTo(20 + (600 - 243.75) / 2);
  });

  it('pillarboxes a frame in a wide box (bars left and right)', () => {
    const r = containRect({ left: 0, top: 0, width: 1000, height: 400 }, viewport);
    expect(r.height).toBeCloseTo(400);
    expect(r.width).toBeCloseTo(640);
    expect(r.left).toBeCloseTo(180);
  });

  it('returns the box itself for degenerate sizes', () => {
    const box = { left: 1, top: 2, width: 3, height: 4 };
    expect(containRect(box, { width: 0, height: 0 })).toEqual(box);
  });
});

describe('clientToViewport', () => {
  const element = { left: 0, top: 100, width: 640, height: 400 };

  it('maps the corners and centre of an exactly-fitting element', () => {
    expect(clientToViewport({ x: 0, y: 100 }, element, viewport, viewport)).toEqual({ x: 0, y: 0 });
    expect(clientToViewport({ x: 320, y: 300 }, element, viewport, viewport)).toEqual({ x: 640, y: 400 });
    // The far edge maps to the last pixel, never one past it.
    expect(clientToViewport({ x: 640, y: 500 }, element, viewport, viewport)).toEqual({ x: 1279, y: 799 });
  });

  it('accounts for letterbox bars', () => {
    const tall = { left: 0, top: 0, width: 390, height: 600 };
    const top = (600 - 243.75) / 2;
    expect(clientToViewport({ x: 195, y: 10 }, tall, viewport, viewport)).toBeNull();
    expect(clientToViewport({ x: 195, y: top + 243.75 / 2 }, tall, viewport, viewport)).toEqual({ x: 640, y: 400 });
  });

  it('uses the decoded frame size, which may be a downscaled copy of the viewport', () => {
    const half = { width: 640, height: 400 };
    expect(clientToViewport({ x: 160, y: 200 }, element, half, viewport)).toEqual({ x: 320, y: 200 });
  });

  it('falls back to the viewport aspect before the first frame arrives', () => {
    expect(clientToViewport({ x: 320, y: 300 }, element, { width: 0, height: 0 }, viewport)).toEqual({ x: 640, y: 400 });
  });

  it('returns null outside the picture unless clamped', () => {
    expect(clientToViewport({ x: -5, y: 120 }, element, viewport, viewport)).toBeNull();
    expect(clientToViewport({ x: -5, y: 120 }, element, viewport, viewport, true)).toEqual({ x: 0, y: 40 });
    expect(clientToViewport({ x: 900, y: 900 }, element, viewport, viewport, true)).toEqual({ x: 1279, y: 799 });
  });

  it('returns null without a viewport', () => {
    expect(clientToViewport({ x: 1, y: 101 }, element, viewport, { width: 0, height: 0 })).toBeNull();
  });
});

describe('viewport helpers', () => {
  it('reports viewport pixels per on-screen pixel', () => {
    expect(viewportPerClientPx({ left: 0, top: 0, width: 640, height: 400 }, viewport, viewport)).toBeCloseTo(2);
    expect(viewportPerClientPx({ left: 0, top: 0, width: 0, height: 0 }, viewport, viewport)).toBe(1);
  });

  it('turns a viewport point into overlay percentages', () => {
    expect(viewportToPercent({ x: 640, y: 200 }, viewport)).toEqual({ left: 50, top: 25 });
    expect(viewportToPercent({ x: 5, y: 5 }, { width: 0, height: 0 })).toEqual({ left: 0, top: 0 });
  });

  it('normalises wheel deltas of every deltaMode to pixels', () => {
    expect(wheelDeltaPx(120, 0, 800)).toBe(120);
    expect(wheelDeltaPx(3, 1, 800)).toBe(120);
    expect(wheelDeltaPx(-1, 2, 800)).toBe(-800);
  });
});

describe('zoom', () => {
  it('snaps back to no zoom at scale 1 and caps the scale', () => {
    expect(clampZoom({ scale: 0.5, x: 10, y: 10 }, 400, 300)).toBe(NO_ZOOM);
    expect(clampZoom({ scale: 10, x: 0, y: 0 }, 400, 300).scale).toBe(MAX_ZOOM);
  });

  it('never leaves empty edges', () => {
    expect(clampZoom({ scale: 2, x: 50, y: -900 }, 400, 300)).toEqual({ scale: 2, x: 0, y: -300 });
  });

  it('keeps the content under the fingers while pinching', () => {
    const start = { zoom: NO_ZOOM, mid: { x: 200, y: 150 }, dist: 100 };
    const z = pinchZoom(start, { x: 200, y: 150 }, 200, 400, 300);
    expect(z.scale).toBeCloseTo(2);
    // The content point (200,150) stays at screen (200,150): 200 = x + 200 * 2.
    expect(z.x).toBeCloseTo(-200);
    expect(z.y).toBeCloseTo(-150);
  });

  it('pans with two fingers at a constant distance', () => {
    const start = { zoom: { scale: 2, x: -200, y: -150 }, mid: { x: 200, y: 150 }, dist: 100 };
    const z = pinchZoom(start, { x: 250, y: 150 }, 100, 400, 300);
    expect(z).toEqual({ scale: 2, x: -150, y: -150 });
  });
});
