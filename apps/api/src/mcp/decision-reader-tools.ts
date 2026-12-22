import { panic, Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_ABSENCE } from "@stll/agent-input";
import { withoutCollectionLinks } from "@stll/api-contract/case-law-body-source";
import {
  decisionParagraphFragment,
  type DecisionParagraphRange,
} from "@stll/api-contract/decision-paragraph-range";
import { DECISION_READER_RESOURCE_URI } from "@stll/mcp-apps/resource-uri";

import type { readDecisionReaderSource } from "@/api/handlers/case-law/decisions/reader";
import type { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";

import type { McpRequestContext } from "./context";
import {
  blocksDecisionOutput,
  openDecisionArgs,
  openDecisionOutput,
  previewProvisionArgs,
  provisionPreviewOutput,
  readDecisionBlocksArgs,
  READER_PAGE_MAX_CHARS,
} from "./decision-reader-contract";
import {
  decodeReaderCursor,
  packReaderSourcePage,
  readerOutline,
  selectReaderWindow,
} from "./decision-reader.logic";
import type { ReaderSource } from "./decision-reader.logic";
import { defineMcpToolSet } from "./tool-types";
import type { McpToolDefinition, TypedMcpToolHandler } from "./tool-types";
import {
  buildCaseLawDecisionAppUrl,
  internalFailureResult,
  invalidCursorResult,
  legalNotFound,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "./tool-utils";
import {
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "./valibot-tool-definition";
import { openMcpRead } from "./write-tool-authority";

const defaultReadSource: typeof readDecisionReaderSource = async (options) =>
  await (
    await import("@/api/handlers/case-law/decisions/reader")
  ).readDecisionReaderSource(options);
const defaultReadPreview: typeof readProvisionPreviewHandler = async (
  options,
) =>
  await (
    await import("@/api/handlers/legislation/provision-preview")
  ).readProvisionPreviewHandler(options);
const withheldReason = {
  code: "source_licence",
  message:
    "The source licence does not permit AI use of the full text. Open the decision in stella.",
} as const;
const metadataOf = ({ decision }: ReaderSource) => ({
  extractionWarnings: decision.extractionWarnings,
  ...(decision.bodySource.textSource === "collection"
    ? { bodySource: withoutCollectionLinks(decision.bodySource) }
    : {}),
  decisionId: decision.id,
  caseNumber: decision.caseNumber.slice(0, 256),
  caseNumberType: decision.caseNumberType,
  courtAbbreviation: decision.courtAbbreviation,
  courtTier: decision.courtTier,
  language: decision.language,
  court: decision.court.slice(0, 256),
  country: decision.country,
  date: decision.decisionDate,
  ecli: decision.ecli,
  url: buildCaseLawDecisionAppUrl({
    decisionId: decision.id,
    caseNumber: decision.caseNumber,
    country: decision.country,
    court: decision.court,
    language: decision.language,
    languageAlternates: decision.languageAlternates,
    slug: decision.slug,
  }),
});
const metadataWithFragment = (
  metadata: ReturnType<typeof metadataOf>,
  paragraphs: DecisionParagraphRange | undefined,
) => ({
  ...metadata,
  url:
    metadata.url === null || paragraphs === undefined
      ? metadata.url
      : `${metadata.url}#${decisionParagraphFragment(paragraphs)}`,
});
const readSource = async (
  context: McpRequestContext,
  options: Parameters<typeof readDecisionReaderSource>[0],
) =>
  await Result.tryPromise(
    async () =>
      await (
        context.testDependencies?.readDecisionReaderSource ?? defaultReadSource
      )(options),
  );
const conflict = () =>
  structuredErrorResult({
    code: "conflict",
    message: "The decision or its anchors changed.",
    hint: "Call read_case_law_decision_blocks without cursor to restart.",
  });
const tooLarge = () =>
  structuredErrorResult({
    code: "result_too_large",
    message: "This reader selection exceeds the page limit.",
    hint: "Open the decision using url in stella, or call open_case_law_decision with a smaller paragraph range.",
  });
const missing = (scope: string) =>
  legalNotFound({
    message: "Decision not found",
    hint: "Pass decisionId from search_case_law results or document.decisionId from resolve_case_law_decision.",
    legalAnswer: {
      reason: "document_unavailable",
      basis: {
        read: "document",
        scope,
        asOf: null,
        completeness: "unchecked",
      },
    },
  });

const common = {
  consumesServices: false,
  access: "read",
  permissions: openMcpRead("public case-law and legislation corpus"),
  readClass: "public",
  anonymized: { exposure: "passthrough" },
  feature: "FEATURE_PUBLIC_LAW",
  scope: "stella:read",
} as const;
const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;
const OPEN_DECISION_TOOL_DEFINITION = defineValibotMcpTool({
  ...common,
  name: "open_case_law_decision",
  annotations: { ...readOnlyAnnotations, title: "Open case-law decision" },
  description:
    "Open a selected decision in the embedded reader. Returns metadata, outline and a text window. paragraphs uses court-printed numbers (48 or 48-53); url opens that range in the web reader.",
  inputSchema: openDecisionArgs,
  _meta: {
    ui: {
      resourceUri: DECISION_READER_RESOURCE_URI,
      visibility: ["app"],
    },
  },
});
const READ_DECISION_BLOCKS_TOOL_DEFINITION = defineValibotMcpTool({
  ...common,
  name: "read_case_law_decision_blocks",
  annotations: {
    ...readOnlyAnnotations,
    title: "Read case-law decision blocks",
  },
  description: `Widget-only decision AST and precomputed anchor streams, at most ${READER_PAGE_MAX_CHARS} JSON characters per page. Concatenate blockFragments.json by blockId/offset and parse when totalChars is reached. Follow nextCursor until null; anchor-only pages complete the decision's links.`,
  inputSchema: readDecisionBlocksArgs,
  _meta: { ui: { visibility: ["app"] } },
});
const PREVIEW_CITED_PROVISION_TOOL_DEFINITION = defineValibotMcpTool({
  ...common,
  name: "preview_cited_provision",
  annotations: { ...readOnlyAnnotations, title: "Preview cited provision" },
  description:
    "Widget-only preview of the exact consolidated provision supplied by a decision anchor.",
  inputSchema: previewProvisionArgs,
  inputAbsence: { "provision.as_of": AGENT_INPUT_ABSENCE.derived },
  _meta: { ui: { visibility: ["app"] } },
});

const openTool: TypedMcpToolHandler<
  v.InferInput<typeof openDecisionOutput>
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    OPEN_DECISION_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const read = await readSource(context, {
    decisionId: brandPersistedCaseLawDecisionId(parsed.output.decision_id),
    phase: "blocks",
    audience: "model",
    surface: "identity",
  });
  if (Result.isError(read)) {
    return internalFailureResult(read.error, "mcp.openTool.read_error");
  }
  if (read.value === null) {
    return missing(parsed.output.decision_id);
  }
  if (read.value.status === "conflict") {
    return conflict();
  }
  const source = read.value;
  const { paragraphs } = parsed.output;
  const { sourceAttribution } = source.decision;
  const metadata = {
    ...metadataWithFragment(metadataOf(source), paragraphs),
    ...(sourceAttribution === undefined ? {} : { sourceAttribution }),
  };
  // The model audience read enforces text access; every outcome retains the target range.
  if (source.textAccess === "withheld") {
    return toolDataResult({ status: "withheld", metadata, withheldReason });
  }
  if (source.ast === null) {
    return toolDataResult({ status: "unavailable", metadata });
  }
  const selected = selectReaderWindow({
    ast: source.ast,
    paragraphs,
  });
  switch (selected.status) {
    case "not_found":
      return legalNotFound({
        message: "Court paragraph range not found",
        hint: "Read the decision in stella and use its printed court paragraph numbers.",
        legalAnswer: {
          reason: "unknown_section",
          basis: {
            read: "document",
            scope: parsed.output.decision_id,
            asOf: null,
            completeness: "complete",
          },
        },
      });
    case "too_large":
      return tooLarge();
    case "selected":
      return toolDataResult({
        status: "available",
        metadata,
        outline: readerOutline(source.ast),
        window: selected.window,
        truncated: selected.truncated,
      });
    default:
      selected satisfies never;
      return panic("Unknown reader selection status");
  }
};

const blocksTool: TypedMcpToolHandler<
  v.InferInput<typeof blocksDecisionOutput>
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    READ_DECISION_BLOCKS_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { decision_id, cursor } = parsed.output;
  const position = cursor === undefined ? null : decodeReaderCursor(cursor);
  if (
    cursor !== undefined &&
    (position === null || position.decisionId !== decision_id)
  ) {
    return invalidCursorResult({
      cursor,
      tool: "read_case_law_decision_blocks",
    });
  }
  const phase = position?.phase ?? "blocks";
  const referenceCursor = position?.referenceCursor ?? undefined;
  const read = await readSource(context, {
    decisionId: brandPersistedCaseLawDecisionId(decision_id),
    phase,
    ...(referenceCursor === undefined ? {} : { referenceCursor }),
    audience: "app",
    surface: "identity",
  });
  if (Result.isError(read)) {
    return internalFailureResult(read.error, "mcp.blocksTool.read_error");
  }
  if (read.value === null) {
    return missing(parsed.output.decision_id);
  }
  if (read.value.status === "conflict") {
    return conflict();
  }
  const source = read.value;
  const metadata = metadataOf(source);
  if (source.textAccess === "withheld") {
    return toolDataResult({
      metadata,
      content: { status: "withheld", withheldReason },
    });
  }
  if (source.ast === null) {
    return toolDataResult({ metadata, content: { status: "unavailable" } });
  }
  const page = packReaderSourcePage({ ast: source.ast, source, position });
  switch (page.status) {
    case "conflict":
      return conflict();
    case "invalid_offset":
      return invalidCursorResult({
        cursor: cursor ?? "",
        tool: "read_case_law_decision_blocks",
      });
    case "too_large":
      return tooLarge();
    case "packed":
      break;
    default:
      page satisfies never;
      return panic("Unknown reader page status");
  }
  const payload = {
    metadata,
    content: {
      status: "available",
      phase: page.phase,
      ...(page.otherEdition !== undefined && {
        otherEdition: page.otherEdition,
      }),
      items: page.items,
      blockFragments: page.blockFragments,
      citationAnchors: page.citationAnchors,
      provisionAnchors: page.provisionAnchors,
      provisionStatus: page.provisionStatus,
      nextCursor: page.nextCursor,
      limit: READER_PAGE_MAX_CHARS,
    },
  } as const;
  if (JSON.stringify(payload).length > READER_PAGE_MAX_CHARS) {
    return tooLarge();
  }
  return toolDataResult(payload);
};

const previewTool: TypedMcpToolHandler<
  v.InferInput<typeof provisionPreviewOutput>
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    PREVIEW_CITED_PROVISION_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const provision = parsed.output.provision;
  const preview = await Result.tryPromise(
    async () =>
      await (
        context.testDependencies?.readProvisionPreviewHandler ??
        defaultReadPreview
      )({
        documentId: brandPersistedLegislationDocumentId(provision.document_id),
        anchor: provision.anchor,
        citedAnchor: provision.cited_anchor,
        asOf: provision.as_of ?? null,
        legislationDb: legislationPublicReadDb,
      }),
  );
  if (Result.isError(preview)) {
    return internalFailureResult(
      preview.error,
      "mcp.previewTool.preview_error",
    );
  }
  if (!("blocks" in preview.value)) {
    const { basis, message, reason } = preview.value.response;
    return legalNotFound({
      message:
        reason === "unknown_section" ? "Cited provision not found" : message,
      hint: "Use the provision reference returned by read_case_law_decision_blocks.",
      legalAnswer: { reason, basis },
    });
  }
  if (JSON.stringify(preview.value).length > READER_PAGE_MAX_CHARS) {
    return tooLarge();
  }
  return toolDataResult(preview.value);
};

export const DECISION_READER_TOOL_SET = defineMcpToolSet(
  [
    OPEN_DECISION_TOOL_DEFINITION,
    READ_DECISION_BLOCKS_TOOL_DEFINITION,
    PREVIEW_CITED_PROVISION_TOOL_DEFINITION,
  ] as const satisfies readonly McpToolDefinition[],
  {
    open_case_law_decision: openTool,
    read_case_law_decision_blocks: blocksTool,
    preview_cited_provision: previewTool,
  },
  {
    open_case_law_decision: defineMcpToolOutput(openDecisionOutput),
    read_case_law_decision_blocks: defineMcpToolOutput(blocksDecisionOutput),
    preview_cited_provision: defineMcpToolOutput(provisionPreviewOutput),
  },
);
