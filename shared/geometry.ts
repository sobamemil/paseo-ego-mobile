export interface Size { width: number; height: number }
export interface Point { x: number; y: number }
export interface Rect extends Size, Point {}
export interface Zoom extends Point { scale: number }

export const DEFAULT_ZOOM: Readonly<Zoom> = Object.freeze({ scale: 1, x: 0, y: 0 });
const MAX_ZOOM = 4;
const MAX_DIMENSION = Number.MAX_SAFE_INTEGER;

function validSize({ width, height }: Size): boolean {
  return Number.isFinite(width) && Number.isFinite(height)
    && width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION;
}

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/** Center the complete frame inside its viewport without stretching either axis. */
export function containedRect(container: Size, frame: Size): Rect | null {
  if (!validSize(container) || !validSize(frame)) return null;
  const ratio = Math.min(container.width / frame.width, container.height / frame.height);
  const width = frame.width * ratio;
  const height = frame.height * ratio;
  if (!validSize({ width, height })) return null;
  return { x: (container.width - width) / 2, y: (container.height - height) / 2, width, height };
}

/** Pan is measured from the viewport center and cannot reveal space beyond the zoomed frame. */
export function constrainZoom(zoom: Zoom, container: Size, frame: Size): Zoom {
  const fit = containedRect(container, frame);
  if (!fit) return { ...DEFAULT_ZOOM };
  const scale = clamp(finite(zoom.scale, 1), 1, MAX_ZOOM);
  const limitX = Math.max(0, (fit.width * scale - container.width) / 2);
  const limitY = Math.max(0, (fit.height * scale - container.height) / 2);
  return { scale, x: limitX > 0 ? clamp(finite(zoom.x), -limitX, limitX) : 0,
    y: limitY > 0 ? clamp(finite(zoom.y), -limitY, limitY) : 0 };
}

/** Keep the frame point under the pinch center stationary when the viewport allows it. */
export function pinchZoom(
  zoom: Zoom, anchor: Point, scaleFactor: number, container: Size, frame: Size,
): Zoom {
  const previous = constrainZoom(zoom, container, frame);
  if (!validSize(container) || !validSize(frame) || !Number.isFinite(anchor.x)
    || !Number.isFinite(anchor.y) || !Number.isFinite(scaleFactor) || scaleFactor <= 0) return previous;

  const next = clamp(previous.scale * scaleFactor, 1, MAX_ZOOM);
  const factor = next / previous.scale;
  const x = anchor.x - container.width / 2;
  const y = anchor.y - container.height / 2;
  return constrainZoom({
    scale: next,
    x: x - (x - previous.x) * factor,
    y: y - (y - previous.y) * factor,
  }, container, frame);
}

/** Return a frame pixel, or null for letterbox space or an invalid pointer. */
export function mapClientPointToPage(
  point: Point, container: Size, frame: Size, zoom: Zoom = DEFAULT_ZOOM,
): Point | null {
  const fit = containedRect(container, frame);
  if (!fit || !Number.isFinite(point.x) || !Number.isFinite(point.y)
    || point.x < 0 || point.y < 0 || point.x >= container.width || point.y >= container.height) return null;

  const adjusted = constrainZoom(zoom, container, frame);
  const width = fit.width * adjusted.scale;
  const height = fit.height * adjusted.scale;
  const left = (container.width - width) / 2 + adjusted.x;
  const top = (container.height - height) / 2 + adjusted.y;
  const x = (point.x - left) / width;
  const y = (point.y - top) / height;
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;
  return { x: x * frame.width, y: y * frame.height };
}
