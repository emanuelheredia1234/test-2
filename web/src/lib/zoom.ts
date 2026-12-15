import type { Point } from './coords';

/** Local (client-side) magnification of the live view: CSS transform translate(x, y) scale(scale). */
export interface Zoom {
  scale: number;
  x: number;
  y: number;
}

export const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };
export const MAX_ZOOM = 4;

/** Keeps the zoomed content covering the w×h box (no empty edges) and the scale within 1..MAX_ZOOM. */
export function clampZoom(z: Zoom, w: number, h: number): Zoom {
  const scale = Math.min(MAX_ZOOM, Math.max(1, z.scale));
  if (scale <= 1.001) return NO_ZOOM;
  return {
    scale,
    x: Math.min(0, Math.max(w - w * scale, z.x)),
    y: Math.min(0, Math.max(h - h * scale, z.y)),
  };
}

export interface PinchStart {
  zoom: Zoom;
  /** Midpoint of the two fingers, relative to the box. */
  mid: Point;
  dist: number;
}

/**
 * Two-finger pinch/pan: the content point that was under the fingers' midpoint at the start stays under the
 * current midpoint while the scale follows the finger distance.
 */
export function pinchZoom(start: PinchStart, mid: Point, dist: number, w: number, h: number): Zoom {
  const scale = Math.min(MAX_ZOOM, Math.max(1, start.zoom.scale * (start.dist > 0 ? dist / start.dist : 1)));
  const cx = (start.mid.x - start.zoom.x) / start.zoom.scale;
  const cy = (start.mid.y - start.zoom.y) / start.zoom.scale;
  return clampZoom({ scale, x: mid.x - cx * scale, y: mid.y - cy * scale }, w, h);
}
