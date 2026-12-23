// The rays of the brand's fluted glass, the one drawing every surface shows:
// `FlutedGlass` on the web and on the desktop, the website's hero, the
// phone's images and the installers (`scripts/brand-glass-images.ts`). They
// carry no ground of their own, so the same rays sit on a light and on a dark
// surface; only their strength differs.

import { panic } from "better-result";

/** The drawing's own coordinates. Surfaces stretch it to their shape. */
const WIDTH = 1000;
const HEIGHT = 975;
const RAY_WIDTH = 57.1;

/** Where along a ray, from its top, each of its opacities applies. */
const OPACITY_STOPS = [
  0, 3, 8, 14, 20, 27, 34, 41, 48, 55, 62, 70, 78, 86, 93, 100,
] as const;

/** One opacity for each stop; a ray with one missing does not compile. */
type OpacityPerStop<Stops extends readonly number[]> = {
  readonly [Stop in keyof Stops]: number;
};

type GlassRay = {
  colour: string;
  opacities: OpacityPerStop<typeof OPACITY_STOPS>;
  x: number;
};

const RAYS = [
  {
    colour: "#4f9bd1",
    opacities: [
      0, 0, 0, 0, 0, 0, 0, 0.003, 0.015, 0.111, 0.348, 0.711, 0.964, 1, 1,
      0.996,
    ],
    x: -4,
  },
  {
    colour: "#4e98d3",
    opacities: [
      0, 0, 0, 0, 0, 0, 0.025, 0.121, 0.309, 0.525, 0.676, 0.766, 0.816, 0.822,
      0.809, 0.789,
    ],
    x: 36.8,
  },
  {
    colour: "#4f97d3",
    opacities: [
      0, 0, 0, 0, 0, 0, 0.049, 0.209, 0.471, 0.705, 0.818, 0.853, 0.866, 0.861,
      0.847, 0.83,
    ],
    x: 77.6,
  },
  {
    colour: "#4e95d4",
    opacities: [
      0, 0, 0, 0.002, 0.02, 0.077, 0.189, 0.346, 0.507, 0.631, 0.687, 0.706,
      0.713, 0.71, 0.703, 0.688,
    ],
    x: 118.4,
  },
  {
    colour: "#4d91d6",
    opacities: [
      0, 0, 0, 0.006, 0.061, 0.21, 0.398, 0.517, 0.564, 0.588, 0.602, 0.617,
      0.623, 0.621, 0.612, 0.6,
    ],
    x: 159.3,
  },
  {
    colour: "#4d90d7",
    opacities: [
      0, 0, 0.004, 0.021, 0.088, 0.253, 0.42, 0.518, 0.554, 0.576, 0.59, 0.606,
      0.608, 0.609, 0.6, 0.588,
    ],
    x: 200.1,
  },
  {
    colour: "#4a86dc",
    opacities: [
      0.003, 0.01, 0.05, 0.145, 0.25, 0.319, 0.356, 0.371, 0.389, 0.402, 0.411,
      0.419, 0.42, 0.421, 0.416, 0.41,
    ],
    x: 240.9,
  },
  {
    colour: "#4884dd",
    opacities: [
      0.005, 0.017, 0.073, 0.189, 0.295, 0.358, 0.371, 0.39, 0.403, 0.411,
      0.419, 0.425, 0.43, 0.43, 0.424, 0.416,
    ],
    x: 281.7,
  },
  {
    colour: "#4285df",
    opacities: [
      0.026, 0.048, 0.11, 0.197, 0.259, 0.286, 0.294, 0.308, 0.314, 0.322,
      0.329, 0.333, 0.335, 0.336, 0.33, 0.327,
    ],
    x: 322.5,
  },
  {
    colour: "#3c86e0",
    opacities: [
      0.045, 0.077, 0.151, 0.224, 0.248, 0.262, 0.269, 0.28, 0.289, 0.293,
      0.298, 0.3, 0.303, 0.303, 0.299, 0.298,
    ],
    x: 363.3,
  },
  {
    colour: "#3988e0",
    opacities: [
      0.043, 0.072, 0.139, 0.199, 0.227, 0.237, 0.252, 0.258, 0.265, 0.274,
      0.278, 0.282, 0.282, 0.283, 0.279, 0.278,
    ],
    x: 404.2,
  },
  {
    colour: "#258de3",
    opacities: [
      0.018, 0.038, 0.072, 0.117, 0.146, 0.158, 0.173, 0.177, 0.181, 0.186,
      0.196, 0.196, 0.199, 0.199, 0.194, 0.192,
    ],
    x: 445,
  },
  {
    colour: "#1789e9",
    opacities: [
      0.012, 0.027, 0.062, 0.112, 0.143, 0.159, 0.166, 0.178, 0.183, 0.191,
      0.191, 0.195, 0.197, 0.195, 0.196, 0.194,
    ],
    x: 485.8,
  },
  {
    colour: "#0b8feb",
    opacities: [
      0.003, 0.005, 0.016, 0.033, 0.047, 0.063, 0.078, 0.089, 0.097, 0.102,
      0.108, 0.11, 0.112, 0.109, 0.11, 0.104,
    ],
    x: 526.6,
  },
  {
    colour: "#549cd1",
    opacities: [
      0, 0, 0, 0.001, 0.006, 0.015, 0.025, 0.035, 0.044, 0.051, 0.054, 0.056,
      0.059, 0.058, 0.058, 0.065,
    ],
    x: 567.4,
  },
  {
    colour: "#549cd1",
    opacities: [
      0, 0, 0, 0, 0, 0, 0, 0.001, 0.001, 0, 0.001, 0.001, 0.001, 0.001, 0.007,
      0.04,
    ],
    x: 608.2,
  },
  {
    colour: "#549cd1",
    opacities: [
      0.005, 0.01, 0.025, 0.033, 0.034, 0.033, 0.032, 0.027, 0.016, 0.01, 0.001,
      0, 0, 0, 0, 0,
    ],
    x: 771.5,
  },
  {
    colour: "#549cd1",
    opacities: [
      0.026, 0.041, 0.068, 0.082, 0.083, 0.083, 0.078, 0.072, 0.057, 0.034,
      0.015, 0.002, 0, 0, 0, 0,
    ],
    x: 812.3,
  },
  {
    colour: "#0692ea",
    opacities: [
      0.146, 0.163, 0.174, 0.18, 0.185, 0.183, 0.18, 0.172, 0.164, 0.146, 0.122,
      0.042, 0, 0, 0, 0,
    ],
    x: 853.1,
  },
  {
    colour: "#1e8ce5",
    opacities: [
      0.213, 0.221, 0.23, 0.236, 0.237, 0.237, 0.233, 0.222, 0.211, 0.197, 0.18,
      0.076, 0, 0, 0, 0,
    ],
    x: 894,
  },
  {
    colour: "#3287e2",
    opacities: [
      0.287, 0.289, 0.296, 0.3, 0.304, 0.302, 0.302, 0.293, 0.28, 0.265, 0.241,
      0.111, 0, 0, 0, 0,
    ],
    x: 934.8,
  },
  {
    colour: "#3e88de",
    opacities: [
      0.33, 0.334, 0.343, 0.351, 0.355, 0.352, 0.348, 0.332, 0.324, 0.306,
      0.249, 0.065, 0, 0, 0, 0,
    ],
    x: 975.6,
  },
] as const satisfies readonly GlassRay[];

const rayGradient = (
  { colour, opacities }: GlassRay,
  index: number,
  scope: string,
) => {
  const stops = OPACITY_STOPS.map((offset, stop) => {
    const opacity = opacities[stop] ?? panic("A ray has an opacity per stop.");
    return `<stop offset="${offset}%" stop-color="${colour}" stop-opacity="${opacity}"/>`;
  });
  return `<linearGradient id="${scope}-ray-${index}" x1="0" y1="0" x2="0" y2="1">${stops.join("")}</linearGradient>`;
};

const rayRect = ({ x }: GlassRay, index: number, scope: string) =>
  `<rect x="${x}" y="0" width="${RAY_WIDTH}" height="${HEIGHT}" fill="url(#${scope}-ray-${index})"/>`;

/**
 * The rays as an SVG without a ground. A page that inlines it more than once
 * gives each its own `scope`, since the ids inside are the page's.
 */
export const flutedGlassSvg = (scope = "glass") =>
  `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg"><defs><filter id="${scope}-blur" x="-8%" y="-2%" width="116%" height="104%"><feGaussianBlur stdDeviation="7 2"/></filter>${RAYS.map((ray, index) => rayGradient(ray, index, scope)).join("")}</defs><g filter="url(#${scope}-blur)">${RAYS.map((ray, index) => rayRect(ray, index, scope)).join("")}</g></svg>`;

/** The rays as an image address, for an `<img>`. */
export const flutedGlassImageUrl = () =>
  `data:image/svg+xml,${encodeURIComponent(flutedGlassSvg())}`;
