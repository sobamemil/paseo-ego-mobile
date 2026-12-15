import assert from "node:assert/strict";
import test from "node:test";
import { containedRect, constrainZoom, DEFAULT_ZOOM, mapClientPointToPage, pinchZoom } from "../shared/geometry";

const container = { width: 300, height: 300 };
const frame = { width: 800, height: 400 };
const point = { x: 150, y: 150 };

test("contains a landscape frame with its original aspect and centered letterbox", () => {
  assert.deepEqual(containedRect(container, frame), { x: 0, y: 75, width: 300, height: 150 });
  assert.deepEqual(containedRect(container, { width: 400, height: 800 }),
    { x: 75, y: 0, width: 150, height: 300 });
});

test("degenerate, oversize and non-finite dimensions do not generate points", () => {
  for (const invalid of [
    { width: 0, height: 100 }, { width: 100, height: -5 },
    { width: 100, height: Number.NaN }, { width: Infinity, height: 100 },
    { width: Number.MAX_VALUE, height: 100 },
  ]) {
    assert.equal(containedRect(container, invalid), null);
    assert.equal(mapClientPointToPage(point, container, invalid), null);
    assert.deepEqual(constrainZoom({ scale: 3, x: 10, y: 10 }, invalid, frame), DEFAULT_ZOOM);
  }
});

test("clamps scale to 1x through 4x and pan independently on each axis", () => {
  assert.deepEqual(constrainZoom({ scale: 8, x: 1000, y: -1000 }, container, frame),
    { scale: 4, x: 450, y: -150 });
  assert.deepEqual(constrainZoom({ scale: 1.5, x: 999, y: 999 }, container, frame),
    { scale: 1.5, x: 75, y: 0 });
  assert.deepEqual(constrainZoom({ scale: 0.1, x: 100, y: -100 }, container, frame), DEFAULT_ZOOM);
  assert.deepEqual(constrainZoom({ scale: NaN, x: Infinity, y: NaN }, container, frame), DEFAULT_ZOOM);
});

test("does not map taps in letterboxes or outside the viewport", () => {
  assert.deepEqual(mapClientPointToPage(point, container, frame), { x: 400, y: 200 });
  assert.deepEqual(mapClientPointToPage({ x: 0, y: 75 }, container, frame), { x: 0, y: 0 });
  for (const outside of [{ x: 150, y: 72 }, { x: 150, y: 225 }, { x: -1, y: 150 }, { x: 300, y: 150 }, { x: 150, y: Infinity }]) {
    assert.equal(mapClientPointToPage(outside, container, frame), null);
  }
});

test("an off-center pinch keeps the tapped frame point fixed where pan permits", () => {
  const square = { width: 600, height: 600 };
  const anchor = { x: 100, y: 200 };
  const previous = mapClientPointToPage(anchor, container, square);
  const zoom = pinchZoom(DEFAULT_ZOOM, anchor, 2, container, square);
  assert.deepEqual(zoom, { scale: 2, x: 50, y: -50 });
  assert.deepEqual(mapClientPointToPage(anchor, container, square, zoom), previous);
  assert.deepEqual(pinchZoom(zoom, anchor, NaN, container, square), zoom);
  assert.deepEqual(pinchZoom(zoom, anchor, 0.1, container, square), DEFAULT_ZOOM);
});
