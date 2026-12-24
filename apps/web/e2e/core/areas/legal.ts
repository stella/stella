import type { WorkflowArea } from "./area";

const tags = {
  statuteInTime: "@core-statute-in-time",
  publicTools: "@core-public-tools",
  caseLawSearch: "@core-case-law-search",
  agentConnect: "@core-agent-connect",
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
    [tags.agentConnect]: {
      screens: ["/consent", "/settings/account/connections"],
    },
  },
  required: {
    [tags.statuteInTime]: ["search-statutes", "navigation", "statute"],
    [tags.publicTools]: ["public-tool-page", "download"],
    [tags.caseLawSearch]: ["search-case-law", "navigation", "decision"],
    [tags.agentConnect]: [
      "approve-oauth-consent",
      "navigation",
      "revoke-oauth-connection",
      "navigation",
      "oauth-connections",
    ],
  },
  writes: {
    "approve-oauth-consent": {
      pattern: /^POST \/api\/auth\/oauth2\/consent$/u,
      domain: null,
    },
    "revoke-oauth-connection": {
      pattern: /^DELETE \/v1\/me\/oauth-connections\/(?<consentId>[^/]+)$/u,
      domain: null,
    },
  },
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
    "oauth-connections": {
      pattern: /^GET \/v1\/me\/oauth-connections$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
