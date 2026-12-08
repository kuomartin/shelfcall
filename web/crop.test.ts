import { test } from "node:test";
import assert from "node:assert/strict";
import { coverCrop } from "./crop.ts";

test("a 4:3 frame in a 2:1 box keeps the middle band", () => {
  assert.deepEqual(coverCrop(1280, 960, 2), { x: 0, y: 160, width: 1280, height: 640 });
});

test("a portrait phone frame in a 2:1 box keeps a short middle band", () => {
  assert.deepEqual(coverCrop(720, 1280, 2), { x: 0, y: 460, width: 720, height: 360 });
});

test("a frame wider than the box is trimmed on both sides", () => {
  assert.deepEqual(coverCrop(3000, 1000, 2), { x: 500, y: 0, width: 2000, height: 1000 });
});
