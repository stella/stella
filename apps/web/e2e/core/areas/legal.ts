import type { WorkflowArea } from "./area";

const tags = {
  statuteInTime: "@core-statute-in-time",
  publicTools: "@core-public-tools",
  caseLawSearch: "@core-case-law-search",
  agentConnect: "@core-agent-connect",
  researchToMatter: "@core-research-to-matter",
  lawBrowse: "@core-law-browse",
  decisionAnalysis: "@core-decision-analysis",
  documentCode: "@core-document-code",
  guidanceReader: "@core-guidance-reader",
  sharepoint: "@core-sharepoint",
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
      screens: ["/knowledge/tools/catalogue", "/knowledge/tools/$entry"],
    },
    [tags.caseLawSearch]: {
      screens: ["/law/cases", "/law/$country/cases/$court/$slug"],
    },
    [tags.lawBrowse]: {
      screens: [
        "/law",
        "/law/$country",
        "/law/$country/courts/$",
        "/law/$country/cases/$court/$language/$slug",
        "/law/coverage",
      ],
    },
    [tags.agentConnect]: {
      screens: ["/consent", "/settings/account/connections"],
    },
    [tags.researchToMatter]: {
      screens: ["/law/cases", "/law/$country/cases/$court/$slug"],
    },
    [tags.documentCode]: { screens: ["/verify/$code"] },
    [tags.guidanceReader]: { screens: ["/guidance/$guidanceId"] },
    [tags.sharepoint]: {
      screens: [
        "/settings/account/connections",
        "/settings/organization/connections",
        "/sharepoint/oauth-callback",
      ],
    },
  },
  required: {
    [tags.statuteInTime]: ["search-statutes", "navigation", "statute"],
    [tags.publicTools]: ["public-tool-page", "download"],
    [tags.caseLawSearch]: ["search-case-law", "navigation", "decision"],
    // Reading an analysis makes it when there is none, so the page's own GET
    // is the write.
    [tags.decisionAnalysis]: [
      "analyse-decision",
      "navigation",
      "analyse-decision",
      "decision-analysis",
      "navigation",
    ],
    // The reply to the first clearing is lost on purpose; the repeated one
    // counts.
    [tags.lawBrowse]: [
      "record-history",
      "navigation",
      "search-history",
      "remove-history-entry",
      "clear-history",
      "navigation",
      "search-history",
    ],
    [tags.agentConnect]: [
      "approve-oauth-consent",
      "navigation",
      "revoke-oauth-connection",
      "navigation",
      "oauth-connections",
    ],
    [tags.researchToMatter]: [
      "annotate-decision",
      "navigation",
      "reader-annotations",
      "create-research-column",
      "run-research-answers",
      "research-answers",
      "matter-links",
    ],
    // The reader opens the code in a browser of their own.
    [tags.documentCode]: ["reference-copy", "sign-in-by-code", "document-code"],
    [tags.guidanceReader]: [
      "sign-in-by-code",
      "navigation",
      "guidance",
      "navigation",
      "guidance",
    ],
    [tags.sharepoint]: [
      "enable-sharepoint",
      "import-sharepoint",
      "versions",
      "download",
      "sync-sharepoint",
      "versions",
      "download",
      "push-sharepoint",
      "navigation",
      "sharepoint-conflicts",
      "resolve-sharepoint-conflict",
      "navigation",
      "sharepoint-conflicts",
      "versions",
      "download",
      "disconnect-sharepoint",
      "sharepoint-connection",
    ],
  },
  writes: {
    "analyse-decision": {
      pattern: /^GET \/v1\/case\/decisions\/(?<decisionId>[^/]+)\/analysis$/u,
      domain: "case-law",
    },
    "record-history": {
      pattern: /^POST \/v1\/search-history$/u,
      domain: "search-history",
    },
    "remove-history-entry": {
      pattern: /^DELETE \/v1\/search-history\/[^/]+$/u,
      domain: "search-history",
    },
    "clear-history": {
      pattern: /^DELETE \/v1\/search-history$/u,
      domain: "search-history",
    },
    "approve-oauth-consent": {
      pattern: /^POST \/api\/auth\/oauth2\/consent$/u,
      domain: null,
    },
    "revoke-oauth-connection": {
      pattern: /^DELETE \/v1\/me\/oauth-connections\/(?<consentId>[^/]+)$/u,
      domain: null,
    },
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
    "resolve-sharepoint-conflict": {
      pattern:
        /^POST \/v1\/sharepoint\/conflicts\/(?<workspaceId>[^/]+)\/(?<entityId>[^/]+)\/[^/]+\/resolve$/u,
      domain: "sharepoint",
    },
    "sync-sharepoint": {
      pattern:
        /^POST \/v1\/sharepoint\/links\/(?<workspaceId>[^/]+)\/(?<entityId>[^/]+)\/sync$/u,
      domain: "sharepoint",
    },
    "disconnect-sharepoint": {
      pattern: /^DELETE \/v1\/sharepoint\/connection$/u,
      domain: "sharepoint",
    },
  },
  asks: {
    "search-statutes": {
      pattern: /^POST \/v1\/law\/statutes\/search$/u,
    },
    "public-tool-page": {
      // The list has an address beside the tools' own pages.
      pattern: /^GET \/knowledge\/tools\/(?!catalogue$)(?<toolSlug>[^/]+)$/u,
    },
    // A copy with the document's reference in its footer.
    "reference-copy": {
      pattern: /^GET \/v1\/files\/(?<workspaceId>[^/]+)\/stamped\/[^/]+$/u,
    },
    "search-case-law": {
      pattern: /^POST \/v1\/case\/decisions\/search$/u,
    },
  },
  reads: {
    "decision-analysis": {
      pattern: /^GET \/v1\/case\/decisions\/(?<decisionId>[^/]+)\/analysis$/u,
    },
    "search-history": { pattern: /^GET \/v1\/search-history$/u },
    statute: {
      pattern: /^GET \/v1\/law\/statutes\/by-slug\/(?<statuteSlug>[^/]+)$/u,
    },
    decision: {
      pattern: /^GET \/v1\/case\/decisions\/by-slug\/(?<decisionSlug>[^/]+)$/u,
    },
    "oauth-connections": {
      pattern: /^GET \/v1\/me\/oauth-connections$/u,
    },
    "reader-annotations": {
      pattern: /^GET \/v1\/reader\/annotations$/u,
    },
    "research-answers": {
      pattern: /^POST \/v1\/case\/research\/answers\/lookup$/u,
    },
    guidance: {
      pattern: /^GET \/v1\/soft-law\/(?<guidanceId>[0-9a-f-]{36})$/u,
    },
    "document-code": {
      pattern: /^GET \/v1\/verify\/(?<documentCode>[^/]+)$/u,
    },
    "matter-links": {
      pattern: /^GET \/v1\/case\/matter-links\/(?<workspaceId>[^/]+)$/u,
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
