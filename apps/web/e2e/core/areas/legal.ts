import type { WorkflowArea } from "./area";

const tags = {
  caseLawSearch: "@core-case-law-search",
  statuteInTime: "@core-statute-in-time",
  researchToMatter: "@core-research-to-matter",
  publicTools: "@core-public-tools",
  agentConnect: "@core-agent-connect",
  sharepoint: "@core-sharepoint",
} as const;

export const legalArea = {
  tags,
  required: {
    [tags.caseLawSearch]: ["search-case-law", "navigation", "decision"],
    [tags.statuteInTime]: ["search-statutes", "navigation", "statute"],
    [tags.researchToMatter]: [
      "annotate-decision",
      "navigation",
      "reader-annotations",
      "create-research-column",
      "run-research-answers",
      "research-answers",
      "matter-links",
    ],
    [tags.publicTools]: ["public-tool-page", "download"],
    [tags.agentConnect]: [
      "approve-oauth-consent",
      "navigation",
      "revoke-oauth-connection",
      "navigation",
      "oauth-connections",
    ],
    [tags.sharepoint]: [
      "enable-sharepoint",
      "import-sharepoint",
      "push-sharepoint",
      "navigation",
      "sharepoint-conflicts",
      "sharepoint-connection",
    ],
  },
  writes: {
    "annotate-decision": {
      pattern: /^POST \/v1\/reader\/annotations$/u,
      domain: "legal-reader",
    },
    "create-research-column": {
      pattern: /^POST \/v1\/case\/research\/columns$/u,
      domain: "case-law",
    },
    "run-research-answers": {
      pattern: /^POST \/v1\/case\/research\/answers\/run$/u,
      domain: "case-law",
    },
    "approve-oauth-consent": {
      pattern: /^POST \/api\/auth\/oauth2\/consent$/u,
      domain: null,
    },
    "revoke-oauth-connection": {
      pattern: /^DELETE \/v1\/me\/oauth-connections\/(?<consentId>[^/]+)$/u,
      domain: "me",
    },
    "enable-sharepoint": {
      pattern: /^PUT \/v1\/sharepoint\/enablement$/u,
      domain: "sharepoint",
    },
    "import-sharepoint": {
      pattern: /^POST \/v1\/sharepoint\/imports\/(?<workspaceId>[^/]+)$/u,
      domain: "sharepoint",
    },
    "push-sharepoint": {
      pattern:
        /^POST \/v1\/sharepoint\/links\/(?<workspaceId>[^/]+)\/(?<entityId>[^/]+)\/push$/u,
      domain: "sharepoint",
    },
  },
  asks: {
    "search-case-law": {
      pattern: /^POST \/v1\/case\/decisions\/search$/u,
    },
    "search-statutes": {
      pattern: /^POST \/v1\/law\/statutes\/search$/u,
    },
    "public-tool-page": {
      pattern: /^GET \/tools\/(?<toolSlug>[^/]+)$/u,
    },
  },
  reads: {
    decision: {
      pattern: /^GET \/v1\/case\/decisions\/by-slug\/(?<decisionSlug>[^/]+)$/u,
    },
    statute: {
      pattern: /^GET \/v1\/law\/statutes\/by-slug\/(?<statuteSlug>[^/]+)$/u,
    },
    "reader-annotations": {
      pattern: /^GET \/v1\/reader\/annotations$/u,
    },
    "research-answers": {
      pattern: /^POST \/v1\/case\/research\/answers\/lookup$/u,
    },
    "matter-links": {
      pattern: /^GET \/v1\/case\/matter-links\/(?<workspaceId>[^/]+)$/u,
    },
    "oauth-connections": {
      pattern: /^GET \/v1\/me\/oauth-connections$/u,
    },
    "sharepoint-conflicts": {
      pattern:
        /^GET \/v1\/sharepoint\/conflicts\/(?<workspaceId>[^/]+)\/(?<entityId>[^/]+)$/u,
    },
    "sharepoint-connection": {
      pattern: /^GET \/v1\/sharepoint\/connection$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
