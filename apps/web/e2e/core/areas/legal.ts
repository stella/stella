import type { WorkflowArea } from "./area";

const tags = {
  statuteInTime: "@core-statute-in-time",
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
  },
  required: {
    [tags.statuteInTime]: ["search-statutes", "navigation", "statute"],
  },
  writes: {},
  asks: {
    "search-statutes": {
      pattern: /^POST \/v1\/law\/statutes\/search$/u,
    },
  },
  reads: {
    statute: {
      pattern: /^GET \/v1\/law\/statutes\/by-slug\/(?<statuteSlug>[^/]+)$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
