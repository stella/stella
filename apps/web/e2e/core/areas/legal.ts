import * as v from "valibot";

import { identifier, type WorkflowArea } from "./area";

/** The run a started write answers with. */
const startedRunId = v.pipe(
  v.object({ run: v.object({ id: identifier }) }),
  v.transform(({ run }) => run.id),
);

const tags = {
  statuteInTime: "@core-statute-in-time",
  publicTools: "@core-public-tools",
  caseLawSearch: "@core-case-law-search",
  agentConnect: "@core-agent-connect",
  researchToMatter: "@core-research-to-matter",
  sharepoint: "@core-sharepoint",
  documentCode: "@core-document-code",
  guidanceReader: "@core-guidance-reader",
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
    [tags.agentConnect]: {
      screens: ["/consent", "/settings/account/connections"],
    },
    [tags.researchToMatter]: {
      screens: ["/law/cases", "/law/$country/cases/$court/$slug"],
    },
    [tags.sharepoint]: {
      screens: [
        "/settings/account/connections",
        "/settings/organization/connections",
        "/sharepoint/oauth-callback",
      ],
      queues: ["sharepoint-write-runs"],
    },
    [tags.documentCode]: { screens: ["/verify/$code"] },
    [tags.guidanceReader]: { screens: ["/guidance/$guidanceId"] },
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
    [tags.researchToMatter]: [
      "annotate-decision",
      "navigation",
      "reader-annotations",
      "create-research-column",
      "run-research-answers",
      "research-answers",
      "matter-links",
    ],
    [tags.sharepoint]: [
      "enable-sharepoint",
      "import-sharepoint",
      "versions",
      "download",
      "push-sharepoint",
      "sharepoint-write-run",
      "navigation",
      "sharepoint-link",
      "versions",
      "download",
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
  },
  writes: {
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
      creates: { target: "runId", id: startedRunId },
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
    "sharepoint-link": {
      pattern:
        /^GET \/v1\/sharepoint\/links\/(?<workspaceId>[^/]+)\/(?<entityId>[^/]+)$/u,
    },
    "sharepoint-write-run": {
      pattern:
        /^GET \/v1\/sharepoint\/write-runs\/(?<workspaceId>[^/]+)\/(?<runId>[^/]+)$/u,
    },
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
  },
} as const satisfies WorkflowArea<typeof tags>;
