import type { WorkflowArea } from "./area";

const tags = {
  statuteInTime: "@core-statute-in-time",
  publicTools: "@core-public-tools",
} as const;

export const legalArea = {
  tags,
  covers: {
    [tags.statuteInTime]: {
      screens: [
        "/law/$country/statutes",
        "/law/$country/statutes/$slug",
        "/law/$country/statutes/$slug/v/$version",
      ],
    },
    [tags.publicTools]: {
      screens: ["/tools", "/tools/$slug"],
    },
  },
  required: {
    [tags.statuteInTime]: ["search-statutes", "navigation", "statute"],
    [tags.publicTools]: ["public-tool-page", "download"],
  },
  writes: {},
  asks: {
    "search-statutes": {
      pattern: /^POST \/v1\/law\/statutes\/search$/u,
    },
    "public-tool-page": {
      pattern: /^GET \/tools\/(?<toolSlug>[^/]+)$/u,
    },
  },
  reads: {
    statute: {
      pattern: /^GET \/v1\/law\/statutes\/by-slug\/(?<statuteSlug>[^/]+)$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
