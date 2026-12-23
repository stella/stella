import type { WorkflowArea } from "./area";

const tags = {
  researchToMatter: "@core-research-to-matter",
  agentConnect: "@core-agent-connect",
  sharepoint: "@core-sharepoint",
} as const;

export const legalArea = {
  tags,
  required: {
    [tags.researchToMatter]: [
      "annotate-decision",
      "navigation",
      "reader-annotations",
      "create-research-column",
      "run-research-answers",
      "research-answers",
      "matter-links",
    ],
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
      "sync-sharepoint",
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
    "sync-sharepoint": {
      pattern:
        /^POST \/v1\/sharepoint\/links\/(?<workspaceId>[^/]+)\/(?<entityId>[^/]+)\/sync$/u,
      domain: "sharepoint",
    },
  },
  asks: {},
  reads: {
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
} as const satisfies WorkflowArea;
