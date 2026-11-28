import { GRID } from './contracts.mjs';

/** The observation's blocked IDs are row-major within this window. */
export function sceneGrid(scene) {
  const { width, height, minX = 0, minY = 0 } = scene?.grid ?? GRID;
  const right = minX + width;
  const bottom = minY + height;
  return {
    width,
    height,
    minX,
    minY,
    right,
    bottom,
    contains: (x, y) => x >= minX && x < right && y >= minY && y < bottom,
    index: (x, y) => (y - minY) * width + x - minX,
  };
}
