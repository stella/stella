// parser-output-unchanged: registering desktop activity access leaves existing ingestion features and parsed records unchanged.
// parser-output-unchanged: assigning the sample case handlers to list verification leaves parsed records unchanged.
// parser-output-unchanged: assigning the client invoice handlers to time billing leaves parsed records unchanged.
// parser-output-unchanged: registering AI memory access leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: registering desktop local agent access leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: requiring time billing for the desktop activity timeline leaves parsed records unchanged.
// parser-output-unchanged: registering desktop dictation access leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: registering conflict-check access leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: gating desktop dictation cleanup on its access leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: registering desktop cloud dictation access leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: registering access to dictation models that keep the audio leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: opening desktop dictation to every member leaves ingestion features and parsed records unchanged.
// parser-output-unchanged: letting members turn on the desktop activity timeline leaves ingestion features and parsed records unchanged.
import type { DesktopFeatureId } from "@stll/api-contract/desktop-feature-access";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";

import type { DeploymentFeatureFlag } from "@/api/lib/deployment-feature";
import { defineFeatureRegistry } from "@/api/lib/feature-access/prerequisites";

type FeatureDefinition = {
  // parser-output-unchanged: enrolment kinds gate access only, never parsed decision output
  enrolment: "invitation" | "self-serve" | "general-availability";
  deploymentFeature?: DeploymentFeatureFlag;
  grantScope?: "organization";
  prerequisites?: readonly string[];
  ownership?: {
    handlerDirectories: readonly string[];
    tableSchemaFiles: readonly string[];
    tableSchemas?: Readonly<Record<string, readonly string[]>>;
    conditionalTableSchemas?: Readonly<Record<string, readonly string[]>>;
    coreModules: readonly string[];
    conditionalModules?: readonly string[];
    dispatchModules?: readonly (
      | { type: "registry"; module: string; registry: string }
      | {
          type: "admitted";
          module: string;
          admission: string;
          /** Where the admission comes from; the MCP feature gate by default. */
          specifier?: string;
        }
    )[];
  };
};

export type FeatureRegistry = Readonly<Record<string, FeatureDefinition>>;

export const AI_MEMORY_FEATURE_ID = "ai-memory";
export const REMEMBER_TOOL_NAME = "remember";
export const SEARCH_MEMORY_TOOL_NAME = "search_memory";

export const LEGAL_LISTS_FEATURE_ID = "legal-lists";

export const CONFLICT_CHECK_FEATURE_ID = "conflict-check";

export const CITATION_CHECK_FEATURE_ID = "citation-check";

export const MATTER_DEADLINES_FEATURE_ID = "matter-deadlines";

export const LIST_VERIFICATION_FEATURE_ID = "list-verification";
export const GENERATED_VIEWS_FEATURE_ID = "generated-views";
export const TABLE_ANALYSIS_FEATURE_ID = "table-analysis";

export const FEATURE_REGISTRY = defineFeatureRegistry({
  [AI_MEMORY_FEATURE_ID]: {
    enrolment: "general-availability",
    deploymentFeature: "FEATURE_AI_MEMORY",
    ownership: {
      handlerDirectories: ["apps/api/src/handlers/memories"],
      tableSchemaFiles: [],
      coreModules: [
        "apps/api/src/lib/memory/persist-explicit-memory.ts",
        "apps/api/src/handlers/chat/memory-context.ts",
      ],
      dispatchModules: [
        {
          type: "admitted",
          module: "apps/api/src/handlers/chat/tools/chat-tools.ts",
          admission: "isMcpDescriptorFeatureEnabled",
        },
        {
          type: "admitted",
          module: "apps/api/src/mcp/memory-tools.ts",
          admission: "resolveFeatureAccess",
          specifier: "@/api/lib/auth/feature-access/context",
        },
        {
          type: "admitted",
          module: "apps/api/src/handlers/chat/chat-prompt.ts",
          admission: "buildMemoryPromptParts",
          specifier: "@/api/handlers/chat/memory-context",
        },
        {
          type: "admitted",
          module: "apps/api/src/lib/scheduler/tasks/memory-curator.ts",
          admission: "isFeatureDeployed",
          specifier: "@/api/lib/feature-access/deployment",
        },
        {
          type: "admitted",
          module: "apps/api/src/lib/scheduler/tasks/memory-extractor.ts",
          admission: "resolveFeatureAccess",
          specifier: "@/api/lib/auth/feature-access/context",
        },
        {
          type: "admitted",
          module: "apps/api/src/lib/scheduler/jobs.ts",
          admission: "isFeatureDeployed",
          specifier: "@/api/lib/feature-access/deployment",
        },
      ],
    },
  },
  // Internal conflict-of-interest checks: dark-launched behind the
  // deployment flag, then opened per organization by an operator grant.
  [CONFLICT_CHECK_FEATURE_ID]: {
    enrolment: "invitation",
    deploymentFeature: "FEATURE_CONFLICT_CHECK",
    ownership: {
      handlerDirectories: ["apps/api/src/handlers/conflict-checks"],
      // The tables stay unowned: organization reset, account export and the
      // status inventory name them, and none of those reads a check.
      tableSchemaFiles: [],
      coreModules: [
        "apps/api/src/lib/conflict-check/decision.ts",
        "apps/api/src/lib/conflict-check/identifiers.ts",
        "apps/api/src/lib/conflict-check/links.ts",
        "apps/api/src/lib/conflict-check/operation.ts",
        "apps/api/src/lib/conflict-check/outcome.ts",
        "apps/api/src/lib/conflict-check/party-index.ts",
        "apps/api/src/lib/conflict-check/project.ts",
        "apps/api/src/lib/conflict-check/screen.ts",
      ],
    },
  },
  // The citation check beside a sentence: dark-launched behind the
  // deployment flag, then opened per organization by an operator grant, since
  // every checked sentence is one decision-model request.
  [CITATION_CHECK_FEATURE_ID]: {
    enrolment: "invitation",
    grantScope: "organization",
    deploymentFeature: "FEATURE_CITATION_CHECK",
    ownership: {
      handlerDirectories: [],
      tableSchemaFiles: [],
      coreModules: [
        "apps/api/src/handlers/case-law/citations/check-decision.ts",
        "apps/api/src/handlers/case-law/citations/check.logic.ts",
        "apps/api/src/handlers/case-law/citations/linked-decision.ts",
      ],
    },
  },
  // Statutory deadlines on matters: dark-launched behind the deployment flag,
  // then opened per organization by an operator grant.
  [MATTER_DEADLINES_FEATURE_ID]: {
    enrolment: "invitation",
    deploymentFeature: "FEATURE_MATTER_DEADLINES",
    ownership: {
      handlerDirectories: ["apps/api/src/handlers/workspaces/deadlines"],
      // The table stays unowned: matter deletion and account export name it.
      tableSchemaFiles: [],
      coreModules: [
        "apps/api/src/lib/workspaces/deadlines/compute.ts",
        "apps/api/src/lib/workspaces/deadlines/quote-span.ts",
      ],
    },
  },
  [LEGAL_LISTS_FEATURE_ID]: {
    enrolment: "invitation",
    deploymentFeature: "FEATURE_LEGAL_LISTS",
    ownership: {
      handlerDirectories: ["apps/api/src/handlers/lists"],
      tableSchemaFiles: [],
      coreModules: [],
    },
  },

  // A member turns this on under Beta Features. The desktop client gates it
  // from its desktop feature access decision; no API source belongs to it.
  // The timeline records time for billing, so it is never enabled without
  // time billing.
  "activity-timeline": {
    prerequisites: ["time-billing"],
    enrolment: "self-serve",
  },
  // A member turns this on under Beta Features. The desktop installs and runs
  // agent CLIs only while this decision is enabled; the chat offers a computer
  // and the runner gateway keeps sockets open only for those it enables.
  "local-agents": {
    enrolment: "self-serve",
  },
  // The three dictation decisions are open to every live member with a
  // verified email. Desktop clients read each one from the served decisions,
  // so all three stay registered.
  //
  // Transcription on the computer plus the optional text cleanup, the only
  // part that reaches the API: `handlers/dictation/cleanup.ts` refuses it
  // without this decision.
  "desktop-dictation": {
    enrolment: "general-availability",
  },
  // Transcription by stella AI; the audio leaves the computer. The desktop
  // offers it, and uploads audio, only while this decision is enabled;
  // `handlers/dictation/desktop-transcription.ts` refuses both of its routes
  // without it.
  "desktop-dictation-cloud": {
    enrolment: "general-availability",
  },
  // Transcription models whose provider keeps the audio and transcript, such
  // as ElevenLabs on a key without zero retention. Clients mark them in the
  // model list and show a notice that the provider stores the audio while
  // one is chosen; the notice informs and never blocks.
  // `handlers/dictation/desktop-transcription.ts` lists them, and transcribes
  // with them, only while this decision is enabled.
  "desktop-dictation-retaining-models": {
    enrolment: "general-availability",
  },
  // Table columns that carry a legal analysis end to end (money extraction,
  // more as they land). Each entry point admits it where its input uses it;
  // the columns already in a matter keep running for every member.
  [TABLE_ANALYSIS_FEATURE_ID]: {
    enrolment: "invitation",
    ownership: {
      handlerDirectories: [],
      tableSchemaFiles: [],
      coreModules: [],
      conditionalModules: [
        "apps/api/src/lib/properties/table-analysis-access.ts",
      ],
    },
  },
  [GENERATED_VIEWS_FEATURE_ID]: {
    enrolment: "general-availability",
    deploymentFeature: "FEATURE_GENERATED_VIEWS",
    ownership: {
      handlerDirectories: [],
      tableSchemaFiles: [],
      coreModules: ["apps/api/src/handlers/chat/tools/show-visual-tools.ts"],
      dispatchModules: [
        {
          type: "admitted",
          module: "apps/api/src/handlers/chat/tools/chat-tools.ts",
          admission: "isMcpDescriptorFeatureEnabled",
        },
      ],
    },
  },
  "invoice-links": {
    enrolment: "invitation",
    grantScope: "organization",
    deploymentFeature: "FEATURE_INVOICE_LINKS",
    prerequisites: ["time-billing"],
    ownership: {
      handlerDirectories: ["apps/api/src/handlers/invoices/sends"],
      tableSchemaFiles: [],
      tableSchemas: {
        "apps/api/src/db/schema/billing.ts": ["invoiceSends"],
      },
      coreModules: [
        "apps/api/src/lib/billing/invoice-links.ts",
        "apps/api/src/lib/billing/invoice-send-delivery.ts",
      ],
      dispatchModules: [
        // Shared lock infrastructure checks invoice scope; callers own feature admission.
        {
          type: "admitted",
          module: "apps/api/src/lib/db/aggregate-lock.ts",
          admission: "invoiceInMatter",
          specifier: "@/api/lib/billing/invoice-scope",
        },
        // Database and lifecycle registries describe metadata; they do not read tenant data.
        {
          type: "registry",
          module: "apps/api/src/db/database-relations.ts",
          registry: "databaseRelations",
        },
        {
          type: "registry",
          module: "apps/api/src/lib/db/transition-specs.ts",
          registry: "TRANSITIONS",
        },
        // Token handlers admit the token's organization through their verifier.
        ...["view", "download"].map((name) => ({
          type: "admitted" as const,
          module: `apps/api/src/handlers/invoice-links/${name}.ts`,
          admission: "verifyInvoiceLinkCaller",
          specifier: "@/api/handlers/invoice-links/link-access",
        })),
        // Lifecycle transitions withdraw authority even without a feature grant.
        {
          type: "admitted",
          module: "apps/api/src/lib/db/transitions.ts",
          admission: "revokeInvoiceLinksAfterTransition",
          specifier: "@/api/lib/billing/invoice-send-revocation",
        },
        {
          type: "admitted",
          module: "apps/api/src/handlers/invoice-links/link-access.ts",
          admission: "isOrganizationFeatureEnabled",
          specifier: "@/api/lib/feature-access/organization",
        },
      ],
    },
  },
  "time-billing": {
    enrolment: "self-serve",
    deploymentFeature: "FEATURE_TIME_BILLING",
    ownership: {
      handlerDirectories: [
        "apps/api/src/handlers/billing-codes",
        "apps/api/src/handlers/client-invoices",
        "apps/api/src/handlers/expenses",
        "apps/api/src/handlers/invoice-reports",
        "apps/api/src/handlers/invoices",
        "apps/api/src/handlers/number-series",
        "apps/api/src/handlers/rates",
        "apps/api/src/handlers/saved-time-narratives",
        "apps/api/src/handlers/seller-profiles",
        "apps/api/src/handlers/time-entries",
        "apps/api/src/handlers/time-timers",
        "apps/api/src/handlers/vat-rates",
      ],
      tableSchemaFiles: [],
      coreModules: [],
      // Registries expose metadata; dispatch owners admit each selected tool.
      // Their callers need no enrolment for unrelated chat.
      dispatchModules: [
        {
          type: "registry",
          module: "apps/api/src/mcp/static-tool-definitions.ts",
          registry: "DEFAULT_MCP_TOOL_SETS",
        },
        {
          type: "admitted",
          module:
            "apps/api/src/handlers/chat/tools/registry-adapter/run-registry-tool.ts",
          admission: "isMcpDescriptorFeatureEnabled",
        },
        {
          type: "admitted",
          module:
            "apps/api/src/handlers/chat/tools/registry-adapter/run-registry-write-tool.ts",
          admission: "isMcpDescriptorFeatureEnabled",
        },
        {
          // The review organization reset seeds time-billing sample data
          // only where the deployment offers the feature.
          type: "admitted",
          module: "apps/api/src/lib/review-organization/time-billing-seed.ts",
          admission: "isDeploymentFeatureEnabled",
          specifier: "@/api/lib/deployment-feature",
        },
      ],
    },
  },
  [LIST_VERIFICATION_FEATURE_ID]: {
    prerequisites: [LEGAL_LISTS_FEATURE_ID],
    enrolment: "invitation",
    ownership: {
      handlerDirectories: [
        "apps/api/src/handlers/lists/verifications",
        "apps/api/src/handlers/lists/fact-extractions",
        "apps/api/src/handlers/lists/sample-case",
        "apps/api/src/handlers/lists/items/fact-details",
        "apps/api/src/handlers/lists/items/sources/verification",
      ],
      tableSchemaFiles: ["apps/api/src/db/schema/lists-verification.ts"],
      coreModules: [
        "apps/api/src/lib/lists/generation/fact-extract.ts",
        "apps/api/src/lib/lists/generation/run-queue.ts",
        "apps/api/src/lib/lists/verification/access-context.ts",
        "apps/api/src/lib/lists/verification/claim-extract.ts",
        "apps/api/src/lib/lists/verification/claim-grade.ts",
        "apps/api/src/lib/lists/verification/evidence.ts",
        "apps/api/src/lib/lists/verification/model-call.ts",
        "apps/api/src/lib/lists/verification/read-run.ts",
        "apps/api/src/lib/lists/verification/review-fold.ts",
        "apps/api/src/lib/lists/verification/run-persistence.ts",
        "apps/api/src/lib/lists/verification/run-queue.ts",
        "apps/api/src/lib/lists/verification/run-summary.ts",
      ],
      conditionalModules: [
        "apps/api/src/lib/lists/verification/view-layout.ts",
      ],
    },
  },
} as const satisfies FeatureRegistry &
  Record<SelfServeFeatureId, FeatureDefinition & { enrolment: "self-serve" }>);

export type FeatureId = keyof typeof FEATURE_REGISTRY;

export const CHAT_ONLY_FEATURE_TOOL_DEFINITIONS = [
  { name: VISUAL_PREVIEW_TOOL_NAME, featureId: GENERATED_VIEWS_FEATURE_ID },
] as const satisfies readonly { name: string; featureId: FeatureId }[];

type RegisteredSelfServeFeatureId = {
  [
    Id in FeatureId
  ]: (typeof FEATURE_REGISTRY)[Id]["enrolment"] extends "self-serve"
    ? Id
    : never;
}[FeatureId];

true satisfies Exclude<
  RegisteredSelfServeFeatureId,
  SelfServeFeatureId
> extends never
  ? true
  : never;

// A member can only turn on what they can also turn on its prerequisites
// for, so a self-serve feature requires only self-serve features.
type SelfServePrerequisite = {
  [Id in SelfServeFeatureId]: (typeof FEATURE_REGISTRY)[Id] extends {
    prerequisites: readonly (infer Prerequisite)[];
  }
    ? Prerequisite
    : never;
}[SelfServeFeatureId];

true satisfies Exclude<SelfServePrerequisite, SelfServeFeatureId> extends never
  ? true
  : never;

true satisfies Exclude<DesktopFeatureId, FeatureId> extends never
  ? true
  : never;
