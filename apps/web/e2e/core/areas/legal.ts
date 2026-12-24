import type { WorkflowArea } from "./area";

const tags = {
  statuteInTime: "@core-statute-in-time",
  publicTools: "@core-public-tools",
  caseLawSearch: "@core-case-law-search",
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
    [tags.caseLawSearch]: {
      screens: ["/law/cases", "/law/$country/cases/$court/$slug"],
    },
  },
  required: {
    [tags.statuteInTime]: ["search-statutes", "navigation", "statute"],
    [tags.publicTools]: ["public-tool-page", "download"],
    [tags.caseLawSearch]: ["search-case-law", "navigation", "decision"],
  },
  writes: {},
  asks: {
    "search-statutes": {
      pattern: /^POST \/v1\/law\/statutes\/search$/u,
    },
    "public-tool-page": {
      pattern: /^GET \/tools\/(?<toolSlug>[^/]+)$/u,
    },
    "search-case-law": {
      pattern: /^POST \/v1\/case\/decisions\/search$/u,
    },
  },
  reads: {
    statute: {
      pattern: /^GET \/v1\/law\/statutes\/by-slug\/(?<statuteSlug>[^/]+)$/u,
    },
    decision: {
      pattern: /^GET \/v1\/case\/decisions\/by-slug\/(?<decisionSlug>[^/]+)$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
