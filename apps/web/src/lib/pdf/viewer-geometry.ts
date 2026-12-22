import { panic } from "better-result";

import type { PageGeometry } from "./viewer-protocol";

export type PageViewport = {
  scale: number;
  rotation: number;
  width: number;
  height: number;
  convertToViewportPoint: (x: number, y: number) => number[];
  convertToPdfPoint: (x: number, y: number) => number[];
};
export const rotationOf = ({ matrix: [a = 0, b = 0] }: PageGeometry) =>
  (360 + 90 * Math.round((Math.atan2(b, a) * 2) / Math.PI)) % 360;

export const viewportFor = (
  geometry: PageGeometry,
  scale: number,
  rotation = rotationOf(geometry),
): PageViewport => {
  const {
    matrix: [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0],
    width: w,
    height: h,
  } = geometry;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0 || !(scale > 0)) {
    return panic("Invalid page transform");
  }
  const turn = (rotation - rotationOf(geometry) + 360) % 360;
  const swap = turn === 90 || turn === 270;
  return {
    scale,
    rotation,
    width: (swap ? h : w) * scale,
    height: (swap ? w : h) * scale,
    convertToViewportPoint: (x, y) => {
      const u = (a * x + c * y + e) * scale;
      const v = (b * x + d * y + f) * scale;
      switch (turn) {
        case 90:
          return [h * scale - v, u];
        case 180:
          return [w * scale - u, h * scale - v];
        case 270:
          return [v, w * scale - u];
        default:
          return [u, v];
      }
    },
    convertToPdfPoint: (x, y) => {
      let u = x / scale;
      let v = y / scale;
      switch (turn) {
        case 90:
          [u, v] = [v, h - u];
          break;
        case 180:
          [u, v] = [w - u, h - v];
          break;
        case 270:
          [u, v] = [w - v, u];
          break;
        default:
          break;
      }
      u -= e;
      v -= f;
      return [(d * u - c * v) / det, (a * v - b * u) / det];
    },
  };
};
