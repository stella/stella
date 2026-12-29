import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { CONTACT_FIELDS } from "@stll/docx-engine/binding-sources";
import type { TemplateStructureError } from "@stll/docx-engine/types";

import type { Transaction } from "@/api/db/root";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { DOCX_MAX_ENTRIES } from "@/api/lib/docx-archive";
import type { AiFieldError } from "@/api/lib/docx/resolve-ai-fields";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { StoreFileDeliveryOptions } from "@/api/lib/file-delivery/store";
import { extractFileDeliveryText } from "@/api/lib/file-delivery/text";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import type { templateDecideConditionsLogic } from "@/api/lib/templates/template-decide-conditions";
import type { DescribeTemplateResult } from "@/api/lib/templates/template-fill-service";
import type { AnonymizeTextFieldsInput } from "@/api/mcp/anonymization-core";
import { MCP_MAX_REQUEST_BODY_BYTES } from "@/api/mcp/constants";
import { handleReadFileDeliveryText } from "@/api/mcp/file-delivery-text-tool";
import type { RegisteredMcpToolInput } from "@/api/mcp/static-tool-definitions";
import { TEMPLATE_FIELD_REFERENCE_URI } from "@/api/mcp/template-field-reference";
import { TEMPLATE_MARKER_REFERENCE_URI } from "@/api/mcp/template-marker-reference";
import { TEMPLATE_TOOL_SET } from "@/api/mcp/template-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { createScopedDbMock, toSafeDbMock } from "@/api/tests/scoped-db-mock";

const storedZip = async (
  entries: Readonly<Record<string, string>>,
): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  for (const [path, value] of Object.entries(entries)) {
    zip.set(path, value);
  }
  return await zip.generate({ compression: "store" });
};

const describeStoredTemplateMock = mock();
const fillStoredTemplateDocxMock = mock();
const fillStoredTemplateWithTextMock = mock();
const fillStoredTemplateWithTextStrictMock = mock();
const createEntityFromBufferMock = mock();
const createEntityVersionFromBufferMock = mock();
const createStoredTemplateMock = mock();
const renameStoredTemplateMock = mock();
const writeStoredTemplateMock = mock();
const safeOutboundFetchBytesMock = mock();
const recordTemplateFillMock = mock();
const storeFileDeliveryMock = mock();
/** The row a staged delivery is stored under. */
const DELIVERY_UPLOAD_ID = toSafeId<"fileComparisonUpload">(
  "00000000-0000-4000-8000-00000000d311",
);
const claimTemplatePersistenceRequestMock = mock();
const recordTemplatePersistenceReceiptMock = mock();
const releaseTemplatePersistenceClaimMock = mock();
const fingerprintTemplatePersistenceRequestMock = mock();
const configureTemplateFieldsMock = mock();
const templateDecideConditionsLogicMock = mock();
const decideTemplateConditionsMock = mock();
const invokePreviewDecisions = async ({
  body,
  abortSignal,
  runDecisions,
}: Parameters<typeof templateDecideConditionsLogic>[0]) =>
  await runDecisions({
    fields: [
      {
        path: "is_consumer",
        inputType: "boolean",
        aiPrompt: "Is this a consumer contract?",
      },
    ],
    values: body.values,
    abortSignal,
  });
const loadOrgSettingsMock = mock();
const anonymizeTextFieldsMock = mock();
/** Empty catalogs, one entry per requested id, like the real loaders. */
const emptyCatalogsByWorkspace = async ({
  workspaceIds,
}: {
  workspaceIds: readonly string[];
}) =>
  await Promise.resolve(
    new Map(workspaceIds.map((workspaceId) => [workspaceId, []])),
  );
// Stubbed so the fill handler never reaches the real (DB-backed) config
// loader or AI model chain; a null config makes AI fields a no-op.
// A null org AI config (the mock returns undefined) makes the real
// ai-field-generator builders return undefined, so AI fields/conditions are a
// no-op without mocking the generator module — which would bleed process-wide
// into ai-field-generator.test.ts (Bun's mock.module is global).

const { getMcpToolDefinition, handleMcpToolCall, listMcpTools } =
  await import("@/api/mcp/tools");

const parseToolPayload = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
) => {
  const item = result.content.at(0);
  if (!item || item.type !== "text") {
    throw new Error("Expected a text MCP response");
  }
  return JSON.parse(item.text) as unknown;
};

// A role without the tool's declared permissions is refused by dispatch
// before the handler runs.
const roleDenied = (toolName: string) => [
  {
    type: "text" as const,
    text: JSON.stringify({
      error: {
        code: "permission_denied",
        message: `Your member role does not permit ${toolName}`,
        hint: "Call tools/list for the tools your role offers, or ask an organization administrator for a role that includes this tool.",
      },
    }),
  },
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What `detail: "full"` adds to the one template a list_templates page holds. */
const listedTemplateDetail = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): Record<string, unknown> => {
  const payload = parseToolPayload(result);
  const templates: unknown = isRecord(payload)
    ? payload["templates"]
    : undefined;
  const listed: unknown =
    Array.isArray(templates) && templates.length === 1
      ? templates.at(0)
      : undefined;
  const detail = isRecord(listed) ? listed["detail"] : undefined;
  if (!isRecord(detail)) {
    throw new TypeError("Expected one listed template with its detail");
  }
  return detail;
};

/** One property of the advertised `fields` overlay item schema. */
const fieldOverlayProperty = (schema: unknown, property: string): unknown => {
  const properties = isRecord(schema) ? schema["properties"] : undefined;
  const fields = isRecord(properties) ? properties["fields"] : undefined;
  const items = isRecord(fields) ? fields["items"] : undefined;
  const itemProperties = isRecord(items) ? items["properties"] : undefined;
  return isRecord(itemProperties) ? itemProperties[property] : undefined;
};

/** The `field` enum of one `source` union branch. */
const fieldEnum = (branch: unknown): unknown => {
  const properties = isRecord(branch) ? branch["properties"] : undefined;
  const field = isRecord(properties) ? properties["field"] : undefined;
  return isRecord(field) ? field["enum"] : undefined;
};

/** The single value a `source` branch's `type` discriminator advertises.
 *  Provider portability makes each discriminator a one-value enum, not a
 *  JSON Schema `const`. */
const sourceBranchType = (branch: unknown): unknown => {
  const properties = isRecord(branch) ? branch["properties"] : undefined;
  const type = isRecord(properties) ? properties["type"] : undefined;
  const values = isRecord(type) ? type["enum"] : undefined;
  return Array.isArray(values) ? values.at(0) : undefined;
};

const sourceBranch = (branches: unknown, type: string): unknown =>
  Array.isArray(branches)
    ? branches.find((branch) => sourceBranchType(branch) === type)
    : undefined;

/** Walks an advertised schema and records the path of every object level (at
 *  any depth, including array items and union branches) that does not close
 *  its property set. */
const collectOpenObjectPaths = (
  schema: unknown,
  path: string,
  open: string[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (schema["type"] === "object" && schema["additionalProperties"] !== false) {
    open.push(path);
  }
  const properties = schema["properties"];
  if (isRecord(properties)) {
    for (const [key, property] of Object.entries(properties)) {
      collectOpenObjectPaths(property, `${path}.${key}`, open);
    }
  }
  collectOpenObjectPaths(schema["items"], `${path}[]`, open);
  const branches = schema["anyOf"];
  if (Array.isArray(branches)) {
    for (const [index, branch] of branches.entries()) {
      collectOpenObjectPaths(branch, `${path}|${index}`, open);
    }
  }
};

// The parsed `error` object of a structured `{ error: { code, message,
// issues? } }` validation envelope.
const validationEnvelope = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): Record<string, unknown> => {
  const payload = parseToolPayload(result);
  if (!isRecord(payload) || !isRecord(payload["error"])) {
    throw new Error("expected a structured error envelope");
  }
  return payload["error"];
};

type SeededEntityTarget =
  | {
      currentVersionId: string;
      readOnly: boolean;
      currentVersion: { fields: { content: { type: string } }[] };
    }
  | { kind: "folder" | "document" }
  | null;

const createScopedDb =
  (
    templates: unknown[] = [],
    entityTargets: Record<string, SeededEntityTarget> = {},
    entityCount = 0,
  ): AuthorizedMcpRequestContext["scopedDb"] =>
  async (run) => {
    // list_templates now uses the core query builder; the chain ignores its
    // column/where/order arguments and resolves to the seeded rows.
    const builder = {
      select: () => builder,
      from: () => builder,
      // The gateway connector load joins two tables; model the step so its
      // read resolves to the (empty by default) seed instead of erroring.
      innerJoin: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: async () => templates,
    };
    return await run(
      transactionDouble({
        ...builder,
        $count: async () => entityCount,
        query: {
          entities: {
            findFirst: async ({ where }: { where: { id: { eq: string } } }) => {
              const id = where.id.eq;
              if (Object.hasOwn(entityTargets, id)) {
                return entityTargets[id];
              }
              if (id === FOLDER_ID) {
                return { kind: "folder" };
              }
              return {
                currentVersionId: "version_1",
                readOnly: false,
                currentVersion: {
                  fields: [{ content: { type: "file" } }],
                },
              };
            },
          },
          templates: { findMany: async () => templates },
          businessRegistryCredentials: { findMany: async () => [] },
          // Public registries remain available without practice jurisdictions.
          organizationSettings: { findFirst: async () => undefined },
        },
      }),
    );
  };

const createContext = ({
  memberRole = "owner",
  scopedDb = createScopedDb(),
  workspaceStatus = "active",
}: {
  memberRole?: AuthorizedMcpRequestContext["memberRole"];
  scopedDb?: AuthorizedMcpRequestContext["scopedDb"];
  workspaceStatus?: "active" | "archived";
} = {}): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: [toSafeId<"workspace">(WORKSPACE_ID)],
    accessibleWorkspaceIdSet: new Set([WORKSPACE_ID]),
    accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, workspaceStatus]]),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole,
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: mock<AuditRecorder>(async () => undefined),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
    testDependencies: {
      describeStoredTemplate: describeStoredTemplateMock,
      fillStoredTemplateDocx: fillStoredTemplateDocxMock,
      fillStoredTemplateWithText: fillStoredTemplateWithTextMock,
      fillStoredTemplateWithTextStrict: fillStoredTemplateWithTextStrictMock,
      createStoredTemplate: createStoredTemplateMock,
      renameStoredTemplate: renameStoredTemplateMock,
      writeStoredTemplate: writeStoredTemplateMock,
      safeOutboundFetchBytes: safeOutboundFetchBytesMock,
      recordTemplateFill: recordTemplateFillMock,
      storeFileDelivery: storeFileDeliveryMock,
      claimTemplatePersistenceRequest: claimTemplatePersistenceRequestMock,
      fingerprintTemplatePersistenceRequest:
        fingerprintTemplatePersistenceRequestMock,
      persistFilledTemplateDocument: createEntityFromBufferMock,
      persistFilledTemplateVersion: createEntityVersionFromBufferMock,
      recordTemplatePersistenceReceipt: recordTemplatePersistenceReceiptMock,
      releaseTemplatePersistenceClaim: releaseTemplatePersistenceClaimMock,
      configureTemplateFields: configureTemplateFieldsMock,
      templateDecideConditionsLogic: templateDecideConditionsLogicMock,
      decideTemplateConditions: decideTemplateConditionsMock,
      loadOrgSettingsForAuth: loadOrgSettingsMock,
      completionDeps: cloudOnlyCompletionDeps,
      anonymizeTextFields: anonymizeTextFieldsMock,
      loadAnonymizationAllowlistCanonicalsByWorkspace: emptyCatalogsByWorkspace,
      loadAnonymizationGazetteerEntriesByWorkspace: emptyCatalogsByWorkspace,
    },
  });

const createOutboundContext = (): AuthorizedMcpRequestContext => ({
  ...createContext(),
  thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
});

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const TEMPLATE_ID = "00000000-0000-4000-8000-000000000000";
/** A well-formed id this organization holds no template under. */
const UNKNOWN_TEMPLATE_ID = "5f0c9d2e-8b7a-4c1d-9e3f-6a2b4c8d0e1f";
const ENTITY_ID = "00000000-0000-4000-8000-000000000001";
const FOLDER_ID = "00000000-0000-4000-8000-000000000002";
const MISSING_FOLDER_ID = "00000000-0000-4000-8000-000000000003";
const NON_FOLDER_ID = "00000000-0000-4000-8000-000000000004";
const MISSING_VERSION_ID = "00000000-0000-4000-8000-000000000005";
const READ_ONLY_VERSION_ID = "00000000-0000-4000-8000-000000000006";
const NON_FILE_VERSION_ID = "00000000-0000-4000-8000-000000000007";
const MISSING_TEMPLATE_ID = "00000000-0000-4000-8000-000000000008";

/** A context whose listing holds the one template a full read then describes. */
const listedTemplateContext = () =>
  createContext({
    scopedDb: createScopedDb([
      {
        id: TEMPLATE_ID,
        cursorCreatedAt: "2026-10-30T12:34:56.123456Z",
        name: "Listed template",
        fieldCount: 3,
        tags: null,
        whenToUse: null,
        whenNotToUse: null,
        updatedAt: new Date(0),
      },
    ]),
  });
const WORKSPACE_ID = "00000000-0000-4000-8000-000000000009";
const fakeTransaction = transactionDouble({});

type PersistFilledDocumentInput = {
  afterCreate: (tx: Transaction, created: unknown) => Promise<void>;
};

type PersistFilledVersionInput = {
  afterWrite: (tx: Transaction, created: unknown) => Promise<void>;
};

/** A real, minimal valid DOCX (well-formed word/document.xml) as base64, so
 *  create_template exercises the real validateDocxBuffer — no module mock to
 *  leak across test files. */
const makeValidDocxBytes = async (
  paragraphs: readonly string[] = ["{{name}}"],
): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  const body = paragraphs
    .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
    .join("");
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`,
  );
  return await zip.generate({ compression: "store" });
};

const makeValidDocxBase64 = async (
  paragraphs: readonly string[] = ["{{name}}"],
): Promise<string> =>
  Buffer.from(await makeValidDocxBytes(paragraphs)).toBase64();

/** A well-formed DOCX that links an external Word template, which the upload
 *  scan rejects. */
const makeAttachedTemplateDocxBase64 = async (): Promise<string> => {
  const zip = await ZipArchive.read(await makeValidDocxBytes());
  zip.set(
    "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" ' +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" ' +
      'Target="https://templates.example/remote.dotm" TargetMode="External"/>' +
      "</Relationships>",
  );
  return Buffer.from(await zip.generate({ compression: "store" })).toBase64();
};

/**
 * The describe payload `describeStoredTemplate` produces, which both authoring
 * tools hand back verbatim. The warning and field computation itself belongs to
 * that producer (and is covered where it lives); here it pins that both tools
 * serve exactly what list_templates' detail mode serves.
 */
type DescribedTemplateSuccess = Extract<
  DescribeTemplateResult,
  { name: string }
>;

const describedTemplate = (overrides: Partial<DescribedTemplateSuccess> = {}) =>
  ({
    name: "NDA",
    fields: [],
    conditions: [],
    computed: [],
    arrays: [],
    warnings: [],
    ...overrides,
  }) satisfies DescribeTemplateResult;

/** A host file reference pointing at `bytes`, as an MCP host would supply. */
const hostFileResponse = (bytes: Uint8Array) =>
  Result.ok({
    body: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ),
    headers: new Headers(),
    ok: true,
    status: 200,
  });

const HOST_FILE_REFERENCE = {
  download_url: "https://files.example/nda.docx",
  file_id: "file_nda",
  file_name: "nda.docx",
  mime_type:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** A real DOCX carrying the given paragraphs, so a fill whose result is read
 *  back through the shared extractor runs the real reader instead of a stub. */
const makeDocxFile = async (paragraphs: string[]): Promise<ScannedFile> => {
  const body = paragraphs
    .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
    .join("");
  const zip = new ZipArchive();
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`,
  );
  return testDocxFile(await zip.generate({ compression: "store" }));
};

describe("MCP template tools", () => {
  test("fill_template advertises registry lookup egress", () => {
    expect(
      TEMPLATE_TOOL_SET.definitions.find(({ name }) => name === "fill_template")
        ?.annotations.openWorldHint,
    ).toBe(true);
  });

  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    describeStoredTemplateMock.mockReset();
    fillStoredTemplateDocxMock.mockReset();
    fillStoredTemplateWithTextMock.mockReset();
    fillStoredTemplateWithTextStrictMock.mockReset();
    createEntityFromBufferMock.mockReset();
    createEntityVersionFromBufferMock.mockReset();
    createStoredTemplateMock.mockReset();
    renameStoredTemplateMock.mockReset();
    writeStoredTemplateMock.mockReset();
    safeOutboundFetchBytesMock.mockReset();
    recordTemplateFillMock.mockReset();
    storeFileDeliveryMock.mockReset();
    storeFileDeliveryMock.mockImplementation(
      async ({ bytes, fileName, contentType }: StoreFileDeliveryOptions) =>
        await Promise.resolve(
          Result.ok({
            delivery: {
              fileName,
              contentType,
              sizeBytes: bytes.byteLength,
              sha256: "a".repeat(64),
              expiresAt: "2026-09-20T12:00:00.000Z",
              downloadUrl: "https://files.example/delivery/template",
            },
            uploadId: DELIVERY_UPLOAD_ID,
          }),
        ),
    );
    claimTemplatePersistenceRequestMock.mockReset();
    claimTemplatePersistenceRequestMock.mockResolvedValue(
      Result.ok({ status: "claimed", claimToken: "claim_1" }),
    );
    recordTemplatePersistenceReceiptMock.mockReset();
    recordTemplatePersistenceReceiptMock.mockResolvedValue(undefined);
    releaseTemplatePersistenceClaimMock.mockReset();
    releaseTemplatePersistenceClaimMock.mockResolvedValue(Result.ok(undefined));
    fingerprintTemplatePersistenceRequestMock.mockReset();
    fingerprintTemplatePersistenceRequestMock.mockReturnValue(
      "request-fingerprint",
    );
    configureTemplateFieldsMock.mockReset();
    templateDecideConditionsLogicMock.mockReset();
    decideTemplateConditionsMock.mockReset();
    loadOrgSettingsMock.mockReset();
    loadOrgSettingsMock.mockImplementation(
      createTestOrgAISettingsGetter({ managedAIResidency: "eu" }),
    );
    anonymizeTextFieldsMock.mockReset();
  });

  afterEach(() => {
    analytics.restore();
  });

  afterAll(() => {
    mock.restore();
  });

  test("registers the template tools under the templates scope", async () => {
    const names = (await listMcpTools(createContext())).map(
      (tool) => tool.name,
    );
    // list_templates absorbed describe_template (M2); template authoring is two
    // intent-shaped tools, create_template and configure_template_fields, in
    // place of the one save_template that advertised both branches;
    // template_marker_reference moved to an MCP resource (M5).
    expect(names).toContain("list_templates");
    expect(names).toContain("fill_template");
    expect(names).toContain("save_filled_template");
    expect(names).toContain("create_template");
    expect(names).toContain("configure_template_fields");
    expect(names).not.toContain("describe_template");
    expect(names).not.toContain("save_template");
    expect(names).not.toContain("template_marker_reference");

    for (const name of [
      "list_templates",
      "fill_template",
      "create_template",
      "configure_template_fields",
    ]) {
      expect((await getMcpToolDefinition(name, createContext()))?.scope).toBe(
        "stella:templates",
      );
    }
    expect(
      (await getMcpToolDefinition("save_filled_template", createContext()))
        ?.scope,
    ).toBe("stella:documents_write");
    expect(
      (await getMcpToolDefinition("save_filled_template", createContext()))
        ?.additionalScopes,
    ).toEqual(["stella:templates"]);
  });

  test("the read template tool is on the anonymized surface; writes are not", async () => {
    const names = (await listMcpTools(createContext(), "anonymized")).map(
      (tool) => tool.name,
    );
    // list_templates (list + detail) is projected (anonymized); the mutating
    // tools stay off the egress-only surface.
    expect(names).toContain("list_templates");
    expect(names).not.toContain("fill_template");
    expect(names).not.toContain("save_filled_template");
    expect(names).not.toContain("create_template");
    expect(names).not.toContain("configure_template_fields");
  });

  test("the projected template tool carries the anonymized templates scope", async () => {
    const definition = await getMcpToolDefinition(
      "list_templates",
      createContext(),
      "anonymized",
    );
    expect(definition?.scope).toBe("stella:templates_anonymized");
  });

  test("each authoring tool's description names the reference resource it needs", async () => {
    const createTemplate = await getMcpToolDefinition(
      "create_template",
      createContext(),
    );
    const configureFields = await getMcpToolDefinition(
      "configure_template_fields",
      createContext(),
    );
    // The grammar and the per-property field guidance stay in the resources:
    // each description carries only its own tool contract plus the URI an
    // agent can read the rest from. Authoring the DOCX is the marker
    // reference; configuring who fills a field is the field reference.
    expect(createTemplate?.description).toContain(
      TEMPLATE_MARKER_REFERENCE_URI,
    );
    expect(createTemplate?.description).not.toContain("{{@clause:");
    expect(configureFields?.description).toContain(
      TEMPLATE_FIELD_REFERENCE_URI,
    );
    expect(configureFields?.description).not.toContain("{{@clause:");
  });

  test("create_template points the agent at the field configuration step", async () => {
    // The split is only navigable if creating names what comes next: an agent
    // that stops after create leaves every field unassigned.
    const createTemplate = await getMcpToolDefinition(
      "create_template",
      createContext(),
    );
    expect(createTemplate?.description).toContain("configure_template_fields");
  });

  test("create_template advertises its host-file and inline limits, and forbids trimming the file to fit", async () => {
    const createTemplate = await getMcpToolDefinition(
      "create_template",
      createContext(),
    );
    const enforcedMegabytes = Math.floor(
      FILE_SIZE_LIMIT_BYTES.document / (1024 * 1024),
    );
    const inlineDocxBytes = Math.floor(
      (Math.floor(MCP_MAX_REQUEST_BODY_BYTES / 2) / 4) * 3,
    );
    expect(createTemplate?.description).toContain(
      `up to ${enforcedMegabytes} MB`,
    );
    expect(createTemplate?.description).toContain(
      `max ${inlineDocxBytes} decoded bytes`,
    );
    expect(createTemplate?.description).toContain(
      "never retype the file or strip parts out to fit",
    );
  });

  test("list_templates' description points at the field reference instead of listing its keys", async () => {
    const listTemplates = await getMcpToolDefinition(
      "list_templates",
      createContext(),
    );
    expect(listTemplates?.description).toContain(TEMPLATE_FIELD_REFERENCE_URI);
    expect(listTemplates?.description).not.toContain("options_from");
  });

  test("configure_template_fields advertises the field entries pointing at the resource", async () => {
    const configureFields = await getMcpToolDefinition(
      "configure_template_fields",
      createContext(),
    );
    const fields = configureFields?.inputSchema.properties?.["fields"];
    expect(isRecord(fields) ? fields["description"] : undefined).toContain(
      TEMPLATE_FIELD_REFERENCE_URI,
    );
  });

  test("configure_template_fields keeps the full source union and every contact field key", async () => {
    const configureFields = await getMcpToolDefinition(
      "configure_template_fields",
      createContext(),
    );
    const source = fieldOverlayProperty(configureFields?.inputSchema, "source");
    const branches = isRecord(source) ? source["anyOf"] : undefined;
    // Who fills a field is one property: every way to fill it is a branch of
    // this union, so a branch that stops being advertised is a lost source.
    expect(
      Array.isArray(branches) ? branches.map(sourceBranchType) : [],
    ).toEqual([
      "person",
      "ai",
      "lookup",
      "contact",
      "party",
      "matter",
      "attorney",
      "firm",
      "formula",
      "condition",
    ]);
    // Moving the prose out must not narrow what the schema accepts: the
    // contact branch still enumerates every built-in contact field key.
    expect(fieldEnum(sourceBranch(branches, "contact"))).toEqual([
      ...CONTACT_FIELDS,
    ]);
  });

  test("every template tool schema closes its objects, bar the free-form value maps", async () => {
    const openPaths: string[] = [];
    for (const name of [
      "list_templates",
      "fill_template",
      "save_filled_template",
      "create_template",
      "configure_template_fields",
    ]) {
      const tool = await getMcpToolDefinition(name, createContext());
      collectOpenObjectPaths(tool?.inputSchema, name, openPaths);
    }
    // The two exceptions are the documented path-to-value maps, whose keys are
    // the template's own field paths.
    expect(openPaths.toSorted()).toEqual([
      "fill_template.values",
      "save_filled_template.values",
    ]);
  });

  test("list_templates returns the org's templates", async () => {
    const rows = [
      {
        id: TEMPLATE_ID,
        name: "NDA",
        fieldCount: 4,
        tags: ["nda"],
        whenToUse: "Use for NDAs",
        whenNotToUse: null,
        updatedAt: new Date(0),
      },
    ];
    const result = await handleMcpToolCall({
      args: {},
      context: createContext({ scopedDb: createScopedDb(rows) }),
      toolName: "list_templates",
    });
    expect(parseToolPayload(result)).toEqual({
      templates: rows.map((row) => ({
        ...row,
        updatedAt: row.updatedAt.toISOString(),
      })),
      nextCursor: null,
    });
  });

  test("list_templates accepts its full precision continuation cursor without exposing its timestamp", async () => {
    const rows = [TEMPLATE_ID, "018f4ad2-3a6d-7000-8b1d-44f76f5df002"].map(
      (id) => ({
        id,
        cursorCreatedAt: "2026-10-30T12:34:56.123456Z",
        name: "NDA",
        fieldCount: 4,
        tags: null,
        whenToUse: null,
        whenNotToUse: null,
        updatedAt: new Date(0),
      }),
    );
    const first = await handleMcpToolCall({
      args: { limit: 1 },
      context: createContext({ scopedDb: createScopedDb(rows) }),
      toolName: "list_templates",
    });
    const payload = parseToolPayload(first);
    if (!isRecord(payload) || typeof payload["nextCursor"] !== "string") {
      throw new TypeError("Expected a continuation cursor");
    }
    expect(payload["templates"]).toEqual(
      rows.slice(0, 1).map(({ cursorCreatedAt, updatedAt, ...item }) => ({
        ...item,
        updatedAt: updatedAt.toISOString(),
      })),
    );
    const second = await handleMcpToolCall({
      args: { limit: 1, cursor: payload["nextCursor"] },
      context: createContext({ scopedDb: createScopedDb(rows.slice(1)) }),
      toolName: "list_templates",
    });
    expect(second.isError).toBeFalsy();
    expect(parseToolPayload(second)).toEqual({
      templates: rows
        .slice(1)
        .map(({ cursorCreatedAt, updatedAt, ...item }) => ({
          ...item,
          updatedAt: updatedAt.toISOString(),
        })),
      nextCursor: null,
    });
  });

  test("list_templates anonymizes template tags in anonymized mode", async () => {
    const rows = [
      {
        id: TEMPLATE_ID,
        name: "Smith NDA",
        fieldCount: 4,
        tags: ["Smith acquisition"],
        whenToUse: "Use for Smith acquisition",
        whenNotToUse: null,
        updatedAt: new Date(0),
      },
    ];
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 3,
        fields: ["[MATTER_1] NDA", "Use for [MATTER_1]", "[MATTER_1]"],
      }),
    );

    const result = await handleMcpToolCall({
      args: {},
      context: createContext({ scopedDb: createScopedDb(rows) }),
      mode: "anonymized",
      toolName: "list_templates",
    });

    expect(parseToolPayload(result)).toEqual({
      templates: [
        {
          ...rows[0],
          updatedAt: new Date(0).toISOString(),
          name: "[MATTER_1] NDA",
          tags: ["[MATTER_1]"],
          whenToUse: "Use for [MATTER_1]",
        },
      ],
      nextCursor: null,
    });
    expect(anonymizeTextFieldsMock.mock.calls.at(0)?.[0]).toMatchObject({
      fields: ["Smith NDA", "Use for Smith acquisition", "Smith acquisition"],
      workspaceId: "org_1",
    });
  });

  test("list_templates (detail) surfaces the full field config for round-tripping", async () => {
    describeStoredTemplateMock.mockResolvedValue({
      name: "Company POA",
      fields: [
        {
          path: "company",
          label: "Company",
          inputType: "text",
          visibleWhen: null,
          required: true,
          hint: "Enter the KRS number",
          options: null,
          lookup: {
            registry: "krs",
            formats: [{ key: "default", template: "[name], KRS [krs]" }],
          },
          validation: { required: true },
          source: null,
          aiSeesDocument: false,
          aiPrompt: null,
          aiAdapt: false,
          optionsFrom: null,
          dateFormat: null,
        },
        {
          path: "scope",
          label: "Scope",
          inputType: "text",
          visibleWhen: "signed",
          required: false,
          hint: null,
          options: null,
          lookup: null,
          validation: null,
          source: null,
          aiSeesDocument: true,
          aiPrompt: "Draft the scope of this power of attorney",
          aiAdapt: false,
          optionsFrom: null,
          dateFormat: null,
        },
        {
          path: "role",
          label: "Role",
          inputType: "select",
          visibleWhen: null,
          required: false,
          hint: null,
          options: ["director", "proxy"],
          lookup: null,
          validation: null,
          source: {
            kind: "party",
            role: "opposing_party",
            field: "displayName",
          },
          aiSeesDocument: false,
          aiPrompt: null,
          aiAdapt: false,
          optionsFrom: "parties",
          dateFormat: null,
        },
      ],
      conditions: [
        { path: "isCorp", kind: "rule", condition: "type == 'corp'" },
        { path: "signed", kind: "asked" },
        { path: "is_consumer", kind: "ai", prompt: "Is this a consumer?" },
      ],
      computed: [{ path: "total", formula: "rent * 12" }],
      arrays: [
        {
          path: "deliverables",
          itemAliases: ["deliverable"],
          itemFieldPaths: ["name", "due_date"],
        },
      ],
      warnings: [],
    } satisfies DescribeTemplateResult);

    const result = await handleMcpToolCall({
      args: { ids: [TEMPLATE_ID], detail: "full" },
      context: listedTemplateContext(),
      toolName: "list_templates",
    });

    expect(describeStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: TEMPLATE_ID }),
    );
    const detail = listedTemplateDetail(result);
    expect(detail).toMatchObject({
      name: "Company POA",
      fields: [
        expect.objectContaining({
          hint: "Enter the KRS number",
          visible_when: null,
          // The whole lookup, registry included, in the shape the `fields`
          // overlay accepts: read, edit, send back.
          source: {
            type: "lookup",
            registry: "krs",
            formats: [{ key: "default", template: "[name], KRS [krs]" }],
          },
          validation: { required: true },
        }),
        expect.objectContaining({
          visible_when: "signed",
          source: {
            type: "ai",
            prompt: "Draft the scope of this power of attorney",
            sees_document: true,
          },
        }),
        expect.objectContaining({
          options: ["director", "proxy"],
          visible_when: null,
          options_from: "parties",
          source: {
            type: "party",
            role: "opposing_party",
            field: "displayName",
          },
        }),
      ],
      computed: [{ path: "total", formula: "rent * 12" }],
      // Every gated block, not only the rule-derived ones: an AI-decided
      // block is otherwise a boolean field with no sign it gates a paragraph.
      conditions: [
        { path: "isCorp", kind: "rule", condition: "type == 'corp'" },
        { path: "signed", kind: "asked" },
        { path: "is_consumer", kind: "ai", prompt: "Is this a consumer?" },
      ],
      // A `{% for %}` loop over object items is surfaced separately from the
      // flat `fields` list so a caller knows to submit it as an array.
      arrays: [
        {
          path: "deliverables",
          itemAliases: ["deliverable"],
          itemFieldPaths: ["name", "due_date"],
        },
      ],
    });
    if (
      !isRecord(detail["configure"]) ||
      !Array.isArray(detail["configure"]["fields"])
    ) {
      throw new TypeError("Expected a configure field skeleton");
    }
    for (const field of detail["configure"]["fields"]) {
      expect(field).not.toHaveProperty("visible_when");
      expect(field).not.toHaveProperty("visibleWhen");
      expect(field).not.toHaveProperty("itemAliases");
    }
    expect(detail["configure"]).not.toHaveProperty("arrays");
  });

  test("list_templates (detail) anonymizes nested field option text", async () => {
    describeStoredTemplateMock.mockResolvedValue({
      name: "Smith POA",
      fields: [
        {
          path: "role",
          label: "Smith role",
          inputType: "select",
          visibleWhen: null,
          required: false,
          hint: null,
          validation: null,
          source: null,
          aiSeesDocument: false,
          aiPrompt: null,
          aiAdapt: false,
          optionsFrom: null,
          dateFormat: null,
          options: ["Smith director"],
          lookup: {
            registry: "krs",
            formats: [
              { key: "default", template: "[company name], Smith registry" },
            ],
          },
        },
      ],
      arrays: [],
      conditions: [],
      computed: [],
      warnings: [
        {
          code: "split_marker",
          path: "{{Smith.name}}",
          message: "{{Smith.name}} is split across runs.",
          hint: "Retype {{Smith.name}} in one run.",
        },
      ],
    } satisfies DescribeTemplateResult);
    anonymizeTextFieldsMock.mockImplementation(
      async ({ fields }: AnonymizeTextFieldsInput) =>
        Result.ok({
          entityCount: fields.length,
          fields: fields.map((field) =>
            field.replaceAll("Smith", "[PERSON_1]"),
          ),
        }),
    );

    const result = await handleMcpToolCall({
      args: { ids: [TEMPLATE_ID], detail: "full" },
      context: listedTemplateContext(),
      mode: "anonymized",
      toolName: "list_templates",
    });

    expect(listedTemplateDetail(result)).toMatchObject({
      name: "[PERSON_1] POA",
      fields: [
        {
          label: "[PERSON_1] role",
          options: ["[PERSON_1] director"],
          source: {
            type: "lookup",
            formats: [
              {
                template: "[company name], [PERSON_1] registry",
              },
            ],
          },
        },
      ],
      // The configure skeleton carries its own copy of each source, with text
      // fields of its own.
      configure: {
        fields: [
          {
            path: "role",
            source: {
              type: "lookup",
              formats: [{ template: "[company name], [PERSON_1] registry" }],
            },
          },
        ],
      },
      warnings: [
        {
          path: "{{[PERSON_1].name}}",
          message: "{{[PERSON_1].name}} is split across runs.",
          hint: "Retype {{[PERSON_1].name}} in one run.",
        },
      ],
    });
    expect(anonymizeTextFieldsMock.mock.calls.at(0)?.[0]).toMatchObject({
      fields: expect.arrayContaining([
        "Listed template",
        "Smith POA",
        "Smith role",
        "Smith director",
        "[company name], Smith registry",
        "{{Smith.name}}",
        "{{Smith.name}} is split across runs.",
        "Retype {{Smith.name}} in one run.",
      ]),
      workspaceId: "org_1",
    });

    // The retired template_id read answers under the earlier top-level keys
    // too, and those carry the same redacted text.
    const earlier = parseToolPayload(
      await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID },
        context: listedTemplateContext(),
        mode: "anonymized",
        toolName: uncheckedMcpToolName(
          "list_templates",
          "checks the retired template_id alias on the anonymized surface",
        ),
      }),
    );
    expect(earlier).toMatchObject({
      name: "[PERSON_1] POA",
      fields: [
        {
          label: "[PERSON_1] role",
          options: ["[PERSON_1] director"],
        },
      ],
      warnings: [{ path: "{{[PERSON_1].name}}" }],
    });
  });

  const companyPoa = () =>
    ({
      name: "Company POA",
      fields: [
        {
          path: "company",
          label: "Company",
          inputType: "text",
          visibleWhen: null,
          required: false,
          hint: null,
          validation: null,
          source: null,
          aiSeesDocument: false,
          aiPrompt: null,
          aiAdapt: false,
          optionsFrom: null,
          dateFormat: null,
          options: null,
          lookup: null,
        },
      ],
      arrays: [],
      conditions: [],
      computed: [],
      warnings: [],
    }) satisfies DescribeTemplateResult;

  const recordPayload = (
    result: Parameters<typeof parseToolPayload>[0],
  ): Record<string, unknown> => {
    const payload = parseToolPayload(result);
    if (!isRecord(payload)) {
      throw new TypeError("Expected a payload object");
    }
    return payload;
  };

  /** The top-level keys a call through `template_id` was answered with. */
  const EARLIER_TEMPLATE_KEYS = [
    "name",
    "fields",
    "conditions",
    "computed",
    "arrays",
    "warnings",
    "configure",
  ];

  // Which rows a page holds for the ids named, and for whom, is checked
  // against real rows in list-selection.db.test.ts; the rows here are given.
  test("list_templates describes no template for a summary", async () => {
    const result = await handleMcpToolCall({
      args: { ids: [TEMPLATE_ID] },
      context: listedTemplateContext(),
      toolName: "list_templates",
    });

    const payload = recordPayload(result);
    expect(payload["templates"]).toEqual([
      expect.not.objectContaining({ detail: expect.anything() }),
    ]);
    expect(describeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("list_templates reads one id in full on the page's one record", async () => {
    describeStoredTemplateMock.mockResolvedValue(companyPoa());

    const result = await handleMcpToolCall({
      args: { ids: [TEMPLATE_ID], detail: "full" },
      context: listedTemplateContext(),
      toolName: "list_templates",
    });

    const payload = recordPayload(result);
    expect(payload["templates"]).toEqual([
      expect.objectContaining({
        id: TEMPLATE_ID,
        name: "Listed template",
        detail: expect.objectContaining({
          name: "Company POA",
          fields: [expect.objectContaining({ path: "company" })],
        }),
      }),
    ]);
    // A caller of `ids` is answered in the current shape alone.
    expect(EARLIER_TEMPLATE_KEYS.filter((key) => key in payload)).toEqual([]);
  });

  test("list_templates answers template_id under the earlier keys too", async () => {
    describeStoredTemplateMock.mockResolvedValue(companyPoa());

    const earlier = recordPayload(
      await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID },
        context: listedTemplateContext(),
        toolName: uncheckedMcpToolName(
          "list_templates",
          "checks the retired template_id alias",
        ),
      }),
    );
    const current = recordPayload(
      await handleMcpToolCall({
        args: { ids: [TEMPLATE_ID], detail: "full" },
        context: listedTemplateContext(),
        toolName: "list_templates",
      }),
    );

    expect(earlier["templates"]).toEqual(current["templates"]);
    expect(earlier["name"]).toBe("Company POA");
    expect(earlier["fields"]).toEqual([
      expect.objectContaining({ path: "company" }),
    ]);
    expect(earlier).toHaveProperty("configure");
  });

  test("list_templates refuses a full read of several ids", async () => {
    const result = await handleMcpToolCall({
      args: { ids: [TEMPLATE_ID, MISSING_TEMPLATE_ID], detail: "full" },
      context: listedTemplateContext(),
      toolName: "list_templates",
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "ids",
        message: 'detail "full" reads one record per call',
        reason: "conflict",
      },
    ]);
    expect(error["hint"]).toContain("Read one id at a time");
    expect(describeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("list_templates (detail) maps a service error to an MCP error", async () => {
    describeStoredTemplateMock.mockResolvedValue({
      error: "Template not found.",
    });

    const result = await handleMcpToolCall({
      args: { ids: [MISSING_TEMPLATE_ID], detail: "full" },
      context: createContext(),
      toolName: "list_templates",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Template not found." },
    ]);
    // A curated service rejection reaches the agent as-is; it is not a defect,
    // so it must not spend an exception event.
    expect(analytics.exceptions()).toEqual([]);
  });

  test("list_templates (detail) keeps stored-file validation issues", async () => {
    describeStoredTemplateMock.mockResolvedValue({
      error: "Stored template failed validation.",
      storedTemplateError: new HandlerError({
        status: 422,
        message: "Stored template failed validation.",
        hint: "Upload a clean template.",
        issues: [{ path: "file", message: "Unsafe content" }],
      }),
    });

    const result = await handleMcpToolCall({
      args: { ids: [TEMPLATE_ID], detail: "full" },
      context: listedTemplateContext(),
      toolName: "list_templates",
    });

    expect(validationEnvelope(result)).toMatchObject({
      code: "validation_error",
      hint: "Upload a clean template.",
      issues: [{ path: "file", message: "Unsafe content" }],
    });
  });

  // timeout: the original delivery and continuation each use the isolated parser.
  test("pages the original filled DOCX when a second render would differ", async () => {
    const first = "a".repeat(20_000);
    const rest = "Original clause";
    const bytes = await minimalDocx(
      `<w:p><w:r><w:t>${first}${rest}</w:t></w:r></w:p>`,
    );
    const file = testDocxFile(bytes);
    const fileName = "agreement.docx";
    const rendered = {
      templateName: "Agreement",
      fileName,
      file,
      text: first + rest,
      conditionDecisions: [],
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [],
    };
    fillStoredTemplateWithTextStrictMock
      .mockResolvedValueOnce(rendered)
      .mockResolvedValue({ ...rendered, text: "A different rendering" });
    const text = await extractFileDeliveryText({
      bytes,
      contentType: DOCX_MIME_TYPE,
      includeText: true,
    });
    const downloadUrl = "https://files.example.test/delivery/agreement";
    storeFileDeliveryMock.mockResolvedValue(
      Result.ok({
        delivery: {
          fileName,
          contentType: DOCX_MIME_TYPE,
          sizeBytes: bytes.byteLength,
          sha256: "a".repeat(64),
          downloadUrl,
          expiresAt: "2099-12-02T09:10:00.000Z",
          text,
        },
        uploadId: DELIVERY_UPLOAD_ID,
      }),
    );
    const context = createContext();
    const response = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: {},
        output_mode: "docx",
        include_text: true,
      },
      context,
      toolName: "fill_template",
    });
    expect(parseToolPayload(response)).toMatchObject({
      download: {
        downloadUrl,
        text: { content: first, nextCursor: first.length },
      },
    });
    if (text.status !== "available" || text.nextCursor === null) {
      throw new TypeError("Expected the first template text cursor");
    }

    const readFile = mock(
      async () =>
        await Promise.resolve(
          Result.ok({
            bytes: Uint8Array.from(bytes).buffer,
            contentType: DOCX_MIME_TYPE,
            fileName: sanitizeFilenamePreservingExtension(fileName),
          }),
        ),
    );
    const page = await handleReadFileDeliveryText(
      {
        args: { download_url: downloadUrl, text_cursor: text.nextCursor },
        context,
      },
      readFile,
    );
    expect(page).toMatchObject({
      status: "success",
      data: { text: { status: "available", content: rest, nextCursor: null } },
    });
    expect(readFile).toHaveBeenCalledWith(
      expect.objectContaining({ url: downloadUrl }),
    );
    expect(fillStoredTemplateWithTextStrictMock).toHaveBeenCalledTimes(1);
    expect(recordTemplateFillMock).toHaveBeenCalledTimes(1);
  }, 30_000);

  test("fill_template returns an expiring DOCX delivery under output_mode=docx", async () => {
    const docxBytes = Buffer.from("PK filled docx bytes");
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: testDocxFile(docxBytes),
      text: "Lease between ACME and Tenant.",
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [
        {
          directive: "#if signature",
          message: "Missing closing directive",
          paragraphIndex: 4,
        },
      ],
    });

    const download = {
      fileName: "lease.docx",
      contentType: DOCX_MIME_TYPE,
      sizeBytes: docxBytes.byteLength,
      sha256: "a".repeat(64),
      downloadUrl: "https://files.example/delivery/lease",
      expiresAt: "2026-09-20T12:00:00.000Z",
    };
    storeFileDeliveryMock.mockResolvedValue(
      Result.ok({ delivery: download, uploadId: DELIVERY_UPLOAD_ID }),
    );
    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: { "tenant.name": "ACME" },
        output_mode: "docx",
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(fillStoredTemplateWithTextStrictMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: TEMPLATE_ID,
        values: { "tenant.name": "ACME" },
        organizationId: toSafeId<"organization">("org_1"),
      }),
    );
    // A directive the renderer could not apply is a shortfall: accepted only
    // under the explicit partial policy, and reported as partial.
    expect(parseToolPayload(result)).toEqual({
      templateName: "Lease",
      completionStatus: "partial",
      download,
      fileName: download.fileName,
      text: "Lease between ACME and Tenant.",
      truncated: false,
      docxBase64: docxBytes.toBase64(),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      structureErrors: [
        {
          directive: "#if signature",
          message: "Missing closing directive",
          paragraphIndex: 4,
        },
      ],
      aiFieldErrors: [],
      decisions: [],
    });
    expect(storeFileDeliveryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bytes: new Uint8Array(docxBytes),
        fileName: "lease.docx",
        kind: "delivery",
      }),
    );
    // The execution is recorded (fill row + audit) so agent fills are audited,
    // with the whole diagnostics record its status is decided on.
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: TEMPLATE_ID,
        organizationId: toSafeId<"organization">("org_1"),
        format: "docx",
        diagnostics: {
          unmatchedPlaceholders: [],
          aiFieldErrors: [],
          undecidedConditions: [],
          clauseWarnings: [],
          structureErrors: [
            {
              directive: "#if signature",
              message: "Missing closing directive",
              paragraphIndex: 4,
            },
          ],
          unusedValues: [],
          unrestoredFields: [],
        },
      }),
    );
  });

  test.each(["text", "docx"])(
    "fill_template retains nonfatal clause warnings in %s output",
    async (output_mode) => {
      const warning = {
        code: "CLAUSE_LEGACY_DIRECTIVES",
        clauseName: "Terms",
        version: 1,
        message:
          "Clause Terms version 1 retains literal legacy directive markers.",
        issues: [{ path: "body.0", message: "Unclosed if" }],
      };
      fillStoredTemplateWithTextStrictMock.mockResolvedValue({
        conditionDecisions: [],
        templateName: "Terms",
        fileName: "terms.docx",
        file: await makeDocxFile(["{% if enabled %}"]),
        text: "{% if enabled %}",
        unmatchedPlaceholders: [],
        unusedValues: [],
        clauseWarnings: [warning],
        aiFieldErrors: [],
        structureErrors: [],
      });
      const result = await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, values: {}, output_mode },
        context: createContext(),
        toolName: "fill_template",
      });
      expect(result.isError).not.toBe(true);
      expect(parseToolPayload(result)).toMatchObject({
        clauseWarnings: [warning],
      });
    },
  );

  test.each(["text", "docx"])(
    "fill_template reports a structure error inside a clause body in %s output",
    async (output_mode) => {
      const structureError = {
        message: "Missing closing directive",
        paragraphIndex: 2,
        directive: "#if notice",
        source: "clause",
        clause: {
          slotKey: "@clause:Terms",
          resolution: "pinned",
          version: 3,
          id: "00000000-0000-4000-8000-000000000001",
          name: "Terms",
        },
      } satisfies Required<TemplateStructureError>;
      fillStoredTemplateWithTextStrictMock.mockResolvedValue({
        conditionDecisions: [],
        templateName: "Terms",
        fileName: "terms.docx",
        file: await makeDocxFile(["Terms"]),
        text: "Terms",
        unmatchedPlaceholders: [],
        unusedValues: [],
        clauseWarnings: [],
        aiFieldErrors: [],
        structureErrors: [structureError],
      });
      const result = await handleMcpToolCall({
        args: {
          template_id: TEMPLATE_ID,
          values: {},
          output_mode,
          completion_mode: "allow_partial",
        },
        context: createContext(),
        toolName: "fill_template",
      });
      expect(result.isError).not.toBe(true);
      expect(parseToolPayload(result)).toMatchObject({
        structureErrors: [structureError],
      });
    },
  );

  test("preview_template_conditions reports bounded incomplete previews", async () => {
    const preview = { state: "incomplete", reason: "clause-limit" };
    templateDecideConditionsLogicMock.mockResolvedValue(
      Result.ok({ conditions: [], model: null, preview }),
    );
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "preview_template_conditions",
    });
    expect(result.isError).not.toBe(true);
    expect(parseToolPayload(result)).toMatchObject({ preview });
  });

  test("fill_template returns rendered text and no base64 by default", async () => {
    const docxFile = await makeDocxFile([
      "Lease between ACME and Tenant.",
      "Signed in Prague.",
    ]);
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: docxFile,
      text: "Lease between ACME and Tenant.\nSigned in Prague.",
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [],
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: { "tenant.name": "ACME" } },
      context: createContext(),
      toolName: "fill_template",
    });

    // The base64 archive is ~4/3 of the document's byte size; an agent that
    // only reads the result must not be charged for it.
    expect(parseToolPayload(result)).toEqual({
      templateName: "Lease",
      fileName: "lease.docx",
      completionStatus: "complete",
      paragraphs: ["Lease between ACME and Tenant.", "Signed in Prague."],
      charCount: 47,
      truncated: false,
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      structureErrors: [],
      aiFieldErrors: [],
      decisions: [],
    });
  });

  test("fill_template reports which tier settled each AI-decided condition", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      templateName: "Lease",
      fileName: "lease.docx",
      file: await makeDocxFile(["Lease between ACME and Tenant."]),
      text: "Lease between ACME and Tenant.",
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [],
      conditionDecisions: [
        {
          path: "is_consumer",
          label: "Consumer contract",
          state: "decided",
          value: true,
          decidedBy: "decision_model",
          probability: 0.94,
        },
        {
          path: "has_arbitration",
          label: "has_arbitration",
          state: "decided",
          value: false,
          decidedBy: "generative_model",
        },
        {
          path: "is_signed",
          label: "Signed",
          state: "decided",
          value: true,
          decidedBy: "user",
        },
        {
          path: "has_penalty",
          label: "Penalty clause",
          state: "undecided",
          reason: "failed",
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: { is_signed: true },
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "fill_template",
    });

    // An excluded block and a block the template never carried render the
    // same, so each condition says what it was settled on and by whom. A
    // condition nothing could settle is reported undecided, never as false,
    // and makes the fill partial.
    expect(parseToolPayload(result)).toMatchObject({
      completionStatus: "partial",
      decisions: [
        {
          path: "is_consumer",
          label: "Consumer contract",
          state: "decided",
          value: true,
          decidedBy: "decision_model",
          probability: 0.94,
        },
        {
          path: "has_arbitration",
          label: "has_arbitration",
          state: "decided",
          value: false,
          decidedBy: "generative_model",
        },
        {
          path: "is_signed",
          label: "Signed",
          state: "decided",
          value: true,
          decidedBy: "user",
        },
        {
          path: "has_penalty",
          label: "Penalty clause",
          state: "undecided",
          reason: "failed",
        },
      ],
    });
  });

  test("fill_template says that the time ran out and how to get what is written", async () => {
    const refusalWith = async (code: AiFieldError["code"]) => {
      fillStoredTemplateWithTextStrictMock.mockResolvedValue({
        templateName: "Lease",
        fileName: "lease.docx",
        file: await makeDocxFile(["Written in time."]),
        text: "Written in time.",
        unmatchedPlaceholders: [],
        unusedValues: [],
        clauseWarnings: [],
        aiFieldErrors: [
          {
            fieldPath: "summary",
            itemIndex: null,
            valuePath: "summary",
            reason: "interrupted",
            message: "The draft was interrupted.",
            code,
          },
        ],
        structureErrors: [],
        conditionDecisions: [],
      });
      const result = await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, values: {} },
        context: createContext(),
        toolName: "fill_template",
      });
      expect(result.isError).toBe(true);
      return validationEnvelope(result);
    };
    expect(await refusalWith(AI_FAILURE_CODES.deadline_exceeded)).toMatchObject(
      {
        message: expect.stringContaining("the time for AI texts ran out"),
        hint: expect.stringMatching(/^Set completion_mode to allow_partial/u),
      },
    );
    expect(
      await refusalWith(AI_FAILURE_CODES.local_runner_failed),
    ).toMatchObject({
      message: expect.not.stringContaining("ran out"),
      hint: expect.stringMatching(/^Call list_templates/u),
    });
  });

  test.each(["failed", "no-backend"] as const)(
    "fill_template refuses a %s undecided AI condition by default with a typed issue",
    async (reason) => {
      fillStoredTemplateWithTextStrictMock.mockResolvedValue({
        templateName: "Lease",
        fileName: "lease.docx",
        file: await makeDocxFile(["Lease between ACME and Tenant."]),
        text: "Lease between ACME and Tenant.",
        unmatchedPlaceholders: [],
        unusedValues: [],
        clauseWarnings: [],
        aiFieldErrors: [],
        structureErrors: [],
        conditionDecisions: [
          {
            path: "has_penalty",
            label: "Penalty clause",
            state: "undecided",
            reason,
          },
        ],
      });

      const result = await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, values: {} },
        context: createContext(),
        toolName: "fill_template",
      });

      expect(result.isError).toBe(true);
      expect(validationEnvelope(result)).toMatchObject({
        code: "validation_error",
        message: `Template fill incomplete; AI-decided conditions left undecided: has_penalty (${reason})`,
        issues: [
          {
            path: "values.has_penalty",
            message: `AI-decided condition "Penalty clause" was left undecided (${reason}); supply true or false for it.`,
          },
        ],
      });
      // The refused fill is still recorded, as partial: its diagnostics carry
      // the undecided condition.
      expect(recordTemplateFillMock).toHaveBeenCalledWith(
        expect.objectContaining({
          diagnostics: expect.objectContaining({
            undecidedConditions: [
              {
                path: "has_penalty",
                label: "Penalty clause",
                state: "undecided",
                reason,
              },
            ],
          }),
        }),
      );
    },
  );

  test("preview_template_conditions answers each condition without filling anything", async () => {
    decideTemplateConditionsMock.mockResolvedValue(
      Result.ok({
        conditions: [
          {
            path: "is_consumer",
            label: "Consumer contract",
            decision: {
              state: "decided",
              decidedBy: "decision_model",
              value: true,
              probability: 0.94,
              confidence: 0.88,
            },
          },
          {
            path: "has_arbitration",
            label: "has_arbitration",
            // The no carries the probability of the no, not of the yes.
            decision: {
              state: "decided",
              decidedBy: "decision_model",
              value: false,
              probability: 0.96,
              confidence: 0.92,
            },
          },
        ],
        model: "jev-1.13.0",
      }),
    );

    templateDecideConditionsLogicMock.mockImplementation(
      invokePreviewDecisions,
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: { party_name: "Acme s.r.o." },
      },
      context: createContext(),
      toolName: "preview_template_conditions",
    });

    expect(decideTemplateConditionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        values: { party_name: "Acme s.r.o." },
        skillContext: {
          type: "session",
          reader: expect.any(Function),
          organizationId: toSafeId<"organization">("org_1"),
          userId: toSafeId<"user">("user_1"),
          safeDb: expect.any(Function),
        },
        orgAIConfig: null,
        abortSignal: expect.any(AbortSignal),
        generation: expect.objectContaining({
          dataClass: "customer",
          task: "classify",
          orgAIConfig: null,
          organizationId: toSafeId<"organization">("org_1"),
          managedAIResidency: "eu",
          tenantWorkspaceIds: [],
          admission: expect.objectContaining({
            type: "organization",
            organizationId: toSafeId<"organization">("org_1"),
          }),
          analytics: expect.objectContaining({
            usageMetering: expect.objectContaining({
              actionType: "chat",
              organizationId: toSafeId<"organization">("org_1"),
              serviceTier: "standard",
              userId: toSafeId<"user">("user_1"),
              workspaceId: { type: "no_matter", reason: "organization" },
            }),
          }),
        }),
        usageMetering: expect.objectContaining({
          actionType: "chat",
          organizationId: toSafeId<"organization">("org_1"),
          serviceTier: "standard",
          userId: toSafeId<"user">("user_1"),
          workspaceId: { type: "no_matter", reason: "organization" },
          callId: expect.any(String),
        }),
      }),
    );
    expect(loadOrgSettingsMock).toHaveBeenCalledWith({
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
    });
    // The same per-condition shape fill_template reports, so an agent that
    // learned one reads the other.
    expect(parseToolPayload(result)).toEqual({
      conditions: [
        {
          path: "is_consumer",
          label: "Consumer contract",
          state: "decided",
          value: true,
          decidedBy: "decision_model",
          decided_by: "decision_model",
          probability: 0.94,
        },
        {
          path: "has_arbitration",
          label: "has_arbitration",
          state: "decided",
          value: false,
          decidedBy: "decision_model",
          decided_by: "decision_model",
          probability: 0.96,
        },
      ],
      model: "jev-1.13.0",
    });
    // Nothing is filled, so nothing is recorded as a use of the template.
    expect(recordTemplateFillMock).not.toHaveBeenCalled();
  });

  test("preview_template_conditions projects generative answers without a decision-model probability", async () => {
    templateDecideConditionsLogicMock.mockResolvedValue(
      Result.ok({
        conditions: [
          {
            path: "is_consumer",
            label: "Consumer contract",
            decision: {
              state: "decided",
              decidedBy: "generative_model",
              value: true,
            },
          },
        ],
        model: "test-generative",
      }),
    );
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "preview_template_conditions",
    });
    expect(parseToolPayload(result)).toEqual({
      conditions: [
        {
          path: "is_consumer",
          label: "Consumer contract",
          state: "decided",
          value: true,
          decidedBy: "generative_model",
          decided_by: "generative_model",
        },
      ],
      model: "test-generative",
    });
  });

  test("preview_template_conditions refuses unauthorized callers before model work", async () => {
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext({ memberRole: "external" }),
      toolName: "preview_template_conditions",
    });
    expect(result.isError).toBe(true);
    expect(parseToolPayload(result)).toMatchObject({
      error: { code: "permission_denied" },
    });
    expect(templateDecideConditionsLogicMock).not.toHaveBeenCalled();
    expect(loadOrgSettingsMock).not.toHaveBeenCalled();
  });

  test("preview_template_conditions stops when organization AI configuration cannot be read", async () => {
    templateDecideConditionsLogicMock.mockImplementation(
      invokePreviewDecisions,
    );
    loadOrgSettingsMock.mockImplementation(
      createTestOrgAISettingsGetter({
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
      }),
    );
    const context = createContext();
    if (context.testDependencies !== undefined) {
      context.testDependencies.completionDeps = () => ({
        ...cloudOnlyCompletionDeps(),
        readCloud: () => ({
          type: "no_model",
          refusal: new HandlerError({
            status: 503,
            code: "internal_error",
            message: "Organization AI configuration unavailable",
          }),
        }),
      });
    }
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context,
      toolName: "preview_template_conditions",
    });
    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)).toMatchObject({
      code: "permission_denied",
    });
    expect(decideTemplateConditionsMock).not.toHaveBeenCalled();
  });

  test.each(["empty", "supplied"] as const)(
    "preview_template_conditions with %s conditions bypasses AI configuration and admission",
    async (mode) => {
      const { scopedDb } = createScopedDbMock({
        query: {
          templates: {
            findFirst: async () => ({
              manifest: {
                fields:
                  mode === "empty"
                    ? []
                    : [
                        {
                          path: "is_consumer",
                          inputType: "boolean",
                          aiPrompt: "Is this a consumer contract?",
                        },
                      ],
                clauseSlots: [],
              },
            }),
          },
        },
      });
      const context = createContext({ scopedDb });
      delete context.testDependencies?.templateDecideConditionsLogic;
      const result = await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, values: { is_consumer: false } },
        context,
        toolName: "preview_template_conditions",
      });
      expect(result.isError).not.toBe(true);
      expect(loadOrgSettingsMock).not.toHaveBeenCalled();
      expect(decideTemplateConditionsMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    { reason: "busy", code: "action_concurrency_busy" },
    { reason: "store_unavailable", code: "limiter_store_unavailable" },
  ] as const)(
    "preview_template_conditions maps action admission %s to its canonical envelope",
    async ({ reason, code }) => {
      templateDecideConditionsLogicMock.mockImplementation(
        invokePreviewDecisions,
      );
      decideTemplateConditionsMock.mockRejectedValue(
        new ActionAdmissionError({
          reason,
          message: "Model action refused",
        }),
      );
      const result = await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, values: {} },
        context: createContext(),
        toolName: "preview_template_conditions",
      });
      expect(result.isError).toBe(true);
      expect(validationEnvelope(result)).toMatchObject({ code });
    },
  );

  test("preview_template_conditions names why a condition stayed undecided", async () => {
    templateDecideConditionsLogicMock.mockResolvedValue(
      Result.ok({
        conditions: [
          {
            path: "no_model",
            label: "No model",
            decision: { state: "undecided", reason: "no-backend" },
          },
          {
            path: "unsure",
            label: "Unsure",
            decision: { state: "undecided", reason: "below-floor" },
          },
          {
            path: "broken",
            label: "Broken",
            decision: { state: "undecided", reason: "failed" },
          },
          {
            path: "later",
            label: "Later",
            decision: { state: "undecided", reason: "at-generation" },
          },
        ],
        model: null,
      }),
    );

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "preview_template_conditions",
    });

    // Never reported as `false`: an undecided block and a block decided false
    // are both excluded, and only one of them is worth retrying.
    expect(parseToolPayload(result)).toEqual({
      conditions: [
        {
          path: "no_model",
          label: "No model",
          state: "undecided",
          reason: "no_decision_model",
        },
        {
          path: "unsure",
          label: "Unsure",
          state: "undecided",
          reason: "below_floor",
        },
        {
          path: "broken",
          label: "Broken",
          state: "undecided",
          reason: "failed",
        },
        {
          path: "later",
          label: "Later",
          state: "undecided",
          reason: "at_generation",
        },
      ],
      model: null,
    });
  });

  test("preview_template_conditions reports an unknown template as not_found", async () => {
    templateDecideConditionsLogicMock.mockResolvedValue(
      Result.err(
        new HandlerError({ status: 404, message: "Template not found" }),
      ),
    );

    const result = await handleMcpToolCall({
      args: { template_id: MISSING_TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "preview_template_conditions",
    });

    expect(result.isError).toBe(true);
    expect(parseToolPayload(result)).toMatchObject({
      error: {
        code: "not_found",
        hint: "Call list_templates to find a template id in this organization.",
      },
    });
  });

  test("fill_template keeps the prefix of a paragraph larger than the text budget", async () => {
    // A document that is one long paragraph must still render: spending the
    // budget on its prefix beats returning an empty preview. Sized well past
    // any plausible budget so the assertion does not restate the constant.
    const oversized = "x".repeat(100_000);
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: await makeDocxFile([oversized, "Trailing paragraph."]),
      text: oversized,
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [],
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: { "tenant.name": "ACME" } },
      context: createContext(),
      toolName: "fill_template",
    });

    const payload = parseToolPayload(result);
    if (!isRecord(payload) || !Array.isArray(payload["paragraphs"])) {
      throw new TypeError("Expected a paragraph preview");
    }
    const first = payload["paragraphs"].at(0);
    if (typeof first !== "string") {
      throw new TypeError("Expected a text paragraph");
    }
    expect(payload["paragraphs"]).toHaveLength(1);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(oversized.length);
    expect(first).toBe("x".repeat(first.length));
    expect(payload["truncated"]).toBe(true);
  });

  test("fill_template rejects unmatched placeholders by default", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: await makeDocxFile(["Zakres: {{scope}}"]),
      text: "Lease between ACME and {{landlord.signature}}.",
      unmatchedPlaceholders: ["landlord.signature"],
      unusedValues: [],
      clauseWarnings: [],
      structureErrors: [],
      aiFieldErrors: [],
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: { "tenant.name": "ACME" } },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)).toEqual(
      expect.objectContaining({
        code: "validation_error",
        message:
          "Template fill incomplete; unmatched placeholders: landlord.signature",
      }),
    );
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          unmatchedPlaceholders: ["landlord.signature"],
        }),
      }),
    );
  });

  test("fill_template returns every missing path while bounding its summary", async () => {
    const unmatchedPlaceholders = Array.from(
      { length: 12 },
      (_, index) => `field_${index}`,
    );
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: testDocxFile(Buffer.from("partial")),
      text: "Partial lease",
      unmatchedPlaceholders,
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(validationEnvelope(result)).toEqual(
      expect.objectContaining({
        message:
          "Template fill incomplete; unmatched placeholders: field_0, field_1, field_2, field_3, field_4, field_5, field_6, field_7, field_8, field_9 (2 more omitted)",
        issues: unmatchedPlaceholders.map((placeholder) => ({
          path: `values.${placeholder}`,
          reason: "missing",
          message: "Template placeholder was not filled",
        })),
        hint: expect.stringContaining(
          "CLI: template list --ids ID --detail full",
        ),
      }),
    );
  });

  test("fill_template returns partial output only after an explicit completion policy", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: await makeDocxFile([
        "Lease between ACME and {{landlord.signature}}.",
      ]),
      text: "Lease between ACME and {{landlord.signature}}.",
      unmatchedPlaceholders: ["landlord.signature"],
      unusedValues: [],
      clauseWarnings: [],
      structureErrors: [],
      aiFieldErrors: [],
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: { "tenant.name": "ACME" },
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolPayload(result)).toEqual(
      expect.objectContaining({
        completionStatus: "partial",
        unmatchedPlaceholders: ["landlord.signature"],
      }),
    );
  });

  test("fill_template rejects a fill whose AI field could not be drafted", async () => {
    // The field is unfilled rather than carrying a value the model stopped
    // writing mid-word, and the tool must not report that fill as complete.
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Power of attorney",
      fileName: "poa.docx",
      file: testDocxFile(Buffer.from("partial")),
      text: "Zakres: {{scope}}",
      unmatchedPlaceholders: ["scope"],
      unusedValues: [],
      clauseWarnings: [],
      structureErrors: [],
      aiFieldErrors: [
        {
          fieldPath: "scope",
          valuePath: "scope",
          itemIndex: null,
          reason: "truncated",
          message:
            "The model reached its output limit before finishing this field.",
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["message"]).toContain("AI-drafted fields that failed: scope");
    expect(
      asTestRaw<{ path: string; message: string; reason: string }[]>(
        error["issues"],
      ),
    ).toContainEqual({
      path: "values.scope",
      reason: "missing",
      message:
        "The model reached its output limit before finishing this field.",
    });
  });

  test("fill_template reports a failed AI draft under an explicit partial policy", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Power of attorney",
      fileName: "poa.docx",
      file: await makeDocxFile(["Zakres: {{scope}}"]),
      text: "Zakres: {{scope}}",
      unmatchedPlaceholders: ["scope"],
      unusedValues: [],
      clauseWarnings: [],
      structureErrors: [],
      aiFieldErrors: [
        {
          fieldPath: "scope",
          valuePath: "scope",
          itemIndex: null,
          reason: "truncated",
          message:
            "The model reached its output limit before finishing this field.",
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: {},
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolPayload(result)).toEqual(
      expect.objectContaining({
        completionStatus: "partial",
        aiFieldErrors: [
          {
            field: "scope",
            reason: "truncated",
            message:
              "The model reached its output limit before finishing this field.",
          },
        ],
      }),
    );
  });

  test("fill_template rejects non-empty unused values by default", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      inputRejection: {
        type: "unused-values",
        keys: ["first", "second"],
      },
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: { first: "value" } },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)).toEqual(
      expect.objectContaining({
        code: "validation_error",
        message: "Unused template value keys: first, second",
      }),
    );
    expect(recordTemplateFillMock).not.toHaveBeenCalled();
  });

  test("fill_template rejects a fill omitting a required, non-AI-fillable field", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      requiredFieldsRejection: [
        {
          path: "governing_law",
          label: "Governing law",
          inputType: "select",
          options: ["Czech", "Slovak"],
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: { "tenant.name": "ACME" } },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)).toEqual(
      expect.objectContaining({
        code: "validation_error",
        message: "Missing required template values: Governing law",
        issues: [expect.objectContaining({ path: "values.governing_law" })],
      }),
    );
    // Never audited: the fill never ran (rejected before any clause/AI/lookup
    // work), so there is nothing to record.
    expect(recordTemplateFillMock).not.toHaveBeenCalled();
  });

  test("fill_template lists every missing required field in issues, not just the message preview", async () => {
    const missingFields = Array.from({ length: 12 }, (_unused, index) => ({
      path: `field_${index}`,
      label: `Field ${index}`,
      inputType: "text",
      options: null,
    }));
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      requiredFieldsRejection: missingFields,
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).toBe(true);
    const envelope = validationEnvelope(result);
    // The summary message previews only the first ten (readability); the
    // machine-readable issues list must still carry all twelve so an agent
    // can supply every missing value in one retry.
    expect(envelope["message"]).toContain("2 more omitted");
    expect(envelope["issues"]).toHaveLength(12);
    expect(envelope["issues"]).toEqual(
      expect.arrayContaining(
        missingFields.map(
          (field) =>
            expect.objectContaining({
              path: `values.${field.path}`,
            }) as unknown,
        ),
      ),
    );
  });

  test("fill_template permits intentional unused values only with an explicit override", async () => {
    fillStoredTemplateWithTextMock.mockResolvedValue({
      conditionDecisions: [],
      templateName: "Lease",
      fileName: "lease.docx",
      file: await makeDocxFile(["Lease"]),
      text: "Lease",
      unmatchedPlaceholders: [],
      unusedValues: ["intentional"],
      clauseWarnings: [],
      structureErrors: [],
      aiFieldErrors: [],
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        values: { intentional: "value" },
        allow_unused_values: true,
      },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolPayload(result)).toEqual(
      expect.objectContaining({
        unusedValues: ["intentional"],
        clauseWarnings: [],
      }),
    );
    expect(fillStoredTemplateWithTextMock).toHaveBeenCalled();
    expect(fillStoredTemplateWithTextStrictMock).not.toHaveBeenCalled();
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({ unusedValues: ["intentional"] }),
      }),
    );
  });

  test("fill_template surfaces an AI usage rejection as an error", async () => {
    // The fill service runs the usage preflight only when the template declares
    // AI fields; an over-quota org gets a rejection the MCP tool surfaces
    // instead of spending model calls.
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      usageRejection: { message: "Monthly AI usage limit reached." },
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: { "tenant.name": "ACME" } },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Monthly AI usage limit reached." },
    ]);
  });

  test("fill_template names the linked clause and corrective call in a directive refusal", async () => {
    const message =
      'Clause "Terms" (00000000-0000-4000-8000-000000000002) in slot @clause:Terms has invalid directives.';
    const hint =
      "Read clause 00000000-0000-4000-8000-000000000002 with list_clauses, then correct slot @clause:Terms in the clause editor or call save_clause.";
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      error: message,
      storedTemplateError: new HandlerError({
        status: 422,
        code: "clause_directives_invalid",
        retryable: false,
        message,
        hint,
        issues: [
          { path: "@clause:Terms.1", message: "Unclosed {% if %} block" },
        ],
      }),
    });
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "fill_template",
    });
    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)).toMatchObject({
      code: "validation_error",
      message,
      hint,
      retryable: false,
      issues: [{ path: "@clause:Terms.1", message: "Unclosed {% if %} block" }],
    });
  });

  test("fill_template keeps a stored-file scanner outage retryable", async () => {
    fillStoredTemplateWithTextStrictMock.mockResolvedValue({
      error: "Scanner unavailable.",
      storedTemplateError: new HandlerError({
        status: 503,
        code: "internal_error",
        message: "Scanner unavailable.",
        hint: "Retry the request.",
      }),
    });

    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, values: {} },
      context: createContext(),
      toolName: "fill_template",
    });

    expect(validationEnvelope(result)).toMatchObject({
      code: "internal_error",
      hint: "Retry the request.",
      retryable: true,
    });
  });

  test("save_filled_template creates a document without returning base64", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [],
      fileName: "lease.docx",
      file: testDocxFile(Buffer.from("filled docx")),
      unmatchedPlaceholders: [],
      unusedValues: ["unused"],
      clauseWarnings: [],
      aiFieldErrors: [],
    });
    createEntityFromBufferMock.mockImplementation(
      async (input: PersistFilledDocumentInput) => {
        const created = {
          entityId: "entity_new",
          entityVersionId: "version_new",
          fieldId: "field_new",
          fileName: "Example Lease.docx",
        };
        await input.afterCreate(fakeTransaction, created);
        return Result.ok(created);
      },
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "create-document-1",
        parent_id: FOLDER_ID,
        name: "Example Lease",
        values: { "tenant.name": "ACME" },
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(createEntityFromBufferMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        parentId: FOLDER_ID,
        fileName: "Example Lease.docx",
        afterCreate: expect.any(Function),
      }),
    );
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: "entity_new",
        entityVersionId: "version_new",
      }),
    );
    expect(recordTemplatePersistenceReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "create-document-1",
        requestFingerprint: "request-fingerprint",
        claimToken: "claim_1",
        result: expect.objectContaining({
          action: "create_document",
          entityId: "entity_new",
          entityVersionId: "version_new",
        }),
      }),
    );
    // A receipt carries every diagnostic kind and the completion decision.
    expect(parseToolPayload(result)).toEqual({
      action: "create_document",
      documentId: "entity_new",
      versionId: "version_new",
      // The wire carries each renamed id under its earlier key as well.
      entityId: "entity_new",
      entityVersionId: "version_new",
      fileName: "Example Lease.docx",
      completionStatus: "complete",
      unmatchedPlaceholders: [],
      unusedValues: ["unused"],
      clauseWarnings: [],
      aiFieldErrors: [],
      undecidedConditions: [],
      structureErrors: [],
      unrestoredFields: [],
    });
    expect(JSON.stringify(parseToolPayload(result))).not.toContain("base64");
  });

  test("save_filled_template rejects a fill omitting a required, non-AI-fillable field", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      requiredFieldsRejection: [
        {
          path: "governing_law",
          label: null,
          inputType: "text",
          options: null,
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "create-document-missing-required",
        values: { "tenant.name": "ACME" },
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)).toEqual(
      expect.objectContaining({
        code: "validation_error",
        message: "Missing required template values: governing_law",
      }),
    );
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();
  });

  test("save_filled_template preserves stored-file scan rejection details", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      error: "Stored template failed validation.",
      storedTemplateError: new HandlerError({
        status: 422,
        message: "Stored template failed validation.",
        issues: [{ path: "file", message: "Unsafe content" }],
      }),
    });

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "scan-rejected-template",
        values: {},
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(validationEnvelope(result)).toMatchObject({
      code: "validation_error",
      issues: [{ path: "file", message: "Unsafe content" }],
    });
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();
  });

  test("save_filled_template rejects failed AI fields by default and releases its claim", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [],
      fileName: "draft.docx",
      file: testDocxFile(Buffer.from("optional field defaulted to blank")),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [
        {
          fieldPath: "scope",
          valuePath: "scope",
          itemIndex: null,
          reason: "truncated",
          message: "Draft truncated",
        },
      ],
    });
    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "failed-ai",
        values: {},
      },
      context: createContext(),
      toolName: "save_filled_template",
    });
    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)["issues"]).toEqual([
      { path: "values.scope", message: "Draft truncated", reason: "missing" },
    ]);
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
    expect(recordTemplatePersistenceReceiptMock).not.toHaveBeenCalled();
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();
  });

  test("save_filled_template persists and audits failed AI fields only under an explicit partial policy", async () => {
    const aiFieldErrors = [
      {
        fieldPath: "contracts.summary",
        valuePath: "contracts[0].summary",
        itemIndex: 1,
        reason: "generation-failed",
        message:
          "AI field generation failed. Retry or provide the value yourself.",
      },
    ];
    fillStoredTemplateDocxMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [],
      fileName: "draft.docx",
      file: testDocxFile(Buffer.from("optional field defaulted to blank")),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors,
    });
    createEntityFromBufferMock.mockImplementation(
      async (input: PersistFilledDocumentInput) => {
        const created = {
          entityId: "entity_partial",
          entityVersionId: "version_partial",
          fieldId: "field_partial",
          fileName: "draft.docx",
        };
        await input.afterCreate(fakeTransaction, created);
        return Result.ok(created);
      },
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "failed-ai-partial",
        values: { contracts: [{}] },
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    const expectedErrors = [
      {
        field: "contracts[0].summary",
        reason: "generation-failed",
        message:
          "AI field generation failed. Retry or provide the value yourself.",
      },
    ];
    expect(parseToolPayload(result)).toEqual(
      expect.objectContaining({ aiFieldErrors: expectedErrors }),
    );
    expect(createEntityFromBufferMock).toHaveBeenCalled();
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          unmatchedPlaceholders: [],
          aiFieldErrors: [expect.anything()],
        }),
      }),
    );
    expect(recordTemplatePersistenceReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ aiFieldErrors: expectedErrors }),
      }),
    );
    expect(releaseTemplatePersistenceClaimMock).not.toHaveBeenCalled();
  });

  test("save_filled_template refuses an undecided AI condition by default and reports it under the partial policy", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [
        {
          path: "is_consumer",
          label: "Consumer contract",
          state: "undecided",
          reason: "no-backend",
        },
      ],
      fileName: "draft.docx",
      file: testDocxFile(Buffer.from("gated block rendered as if false")),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
    });
    createEntityFromBufferMock.mockImplementation(
      async (input: PersistFilledDocumentInput) => {
        const created = {
          entityId: "entity_partial",
          entityVersionId: "version_partial",
          fieldId: "field_partial",
          fileName: "draft.docx",
        };
        await input.afterCreate(fakeTransaction, created);
        return Result.ok(created);
      },
    );
    const args = {
      action: "create_document" as const,
      template_id: TEMPLATE_ID,
      matter_id: WORKSPACE_ID,
      idempotency_key: "undecided-condition",
      values: {},
    };

    const refused = await handleMcpToolCall({
      args,
      context: createContext(),
      toolName: "save_filled_template",
    });
    expect(refused.isError).toBe(true);
    expect(validationEnvelope(refused)["issues"]).toEqual([
      {
        path: "values.is_consumer",
        reason: "missing",
        message:
          'AI-decided condition "Consumer contract" was left undecided (no-backend); supply true or false for it.',
      },
    ]);
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
    expect(recordTemplatePersistenceReceiptMock).not.toHaveBeenCalled();
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();

    const result = await handleMcpToolCall({
      args: { ...args, completion_mode: "allow_partial" },
      context: createContext(),
      toolName: "save_filled_template",
    });
    const expectedUndecided = [
      {
        path: "is_consumer",
        label: "Consumer contract",
        state: "undecided",
        reason: "no_decision_model",
      },
    ];
    expect(parseToolPayload(result)).toEqual(
      expect.objectContaining({ undecidedConditions: expectedUndecided }),
    );
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          undecidedConditions: [
            expect.objectContaining({ path: "is_consumer" }),
          ],
        }),
      }),
    );
    expect(recordTemplatePersistenceReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          undecidedConditions: expectedUndecided,
        }),
      }),
    );
  });

  test("save_filled_template create_version rejects failed AI fields by default before writing", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [],
      fileName: "draft.docx",
      file: testDocxFile(Buffer.from("optional field defaulted to blank")),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [
        {
          fieldPath: "contracts.summary",
          valuePath: "contracts[0].summary",
          itemIndex: 1,
          reason: "truncated",
          message: "Draft truncated",
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        document_id: ENTITY_ID,
        idempotency_key: "failed-ai-version",
        values: { contracts: [{}] },
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(validationEnvelope(result)["issues"]).toEqual([
      {
        path: "values.contracts[0].summary",
        message: "Draft truncated",
        reason: "missing",
      },
    ]);
    expect(createEntityVersionFromBufferMock).not.toHaveBeenCalled();
    expect(recordTemplatePersistenceReceiptMock).not.toHaveBeenCalled();
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();
  });

  test("save_filled_template create_version receipts exact AI errors under an explicit partial policy", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      structureErrors: [],
      conditionDecisions: [],
      fileName: "draft.docx",
      file: testDocxFile(Buffer.from("optional field defaulted to blank")),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [
        {
          fieldPath: "contracts.summary",
          valuePath: "contracts[0].summary",
          itemIndex: 1,
          reason: "generation-failed",
          message:
            "AI field generation failed. Retry or provide the value yourself.",
        },
      ],
    });
    createEntityVersionFromBufferMock.mockImplementation(
      async (input: PersistFilledVersionInput) => {
        const created = {
          status: "ok",
          entityId: ENTITY_ID,
          entityVersionId: "version_partial",
          fieldId: "field_partial",
          fileName: "draft.docx",
          versionNumber: 3,
        };
        await input.afterWrite(fakeTransaction, created);
        return Result.ok(created);
      },
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        document_id: ENTITY_ID,
        idempotency_key: "failed-ai-version-partial",
        values: { contracts: [{}] },
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    const expectedErrors = [
      {
        field: "contracts[0].summary",
        reason: "generation-failed",
        message:
          "AI field generation failed. Retry or provide the value yourself.",
      },
    ];
    expect(parseToolPayload(result)).toEqual(
      expect.objectContaining({
        action: "create_version",
        aiFieldErrors: expectedErrors,
      }),
    );
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          aiFieldErrors: [expect.anything()],
        }),
      }),
    );
    expect(recordTemplatePersistenceReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ aiFieldErrors: expectedErrors }),
      }),
    );
    expect(releaseTemplatePersistenceClaimMock).not.toHaveBeenCalled();
  });

  test("failed row drafts return indexed value paths and record the AI shortfall", async () => {
    for (const fieldPath of ["contracts.summary", "client.contracts.summary"]) {
      fillStoredTemplateWithTextStrictMock.mockResolvedValue({
        structureErrors: [],
        conditionDecisions: [],
        templateName: "Summary",
        fileName: "summary.docx",
        file: testDocxFile(Buffer.from("blank optional value")),
        text: "Summary:",
        unmatchedPlaceholders: [],
        unusedValues: [],
        clauseWarnings: [],
        aiFieldErrors: [
          {
            fieldPath,
            valuePath: fieldPath.replace(".summary", "[1].summary"),
            itemIndex: 2,
            reason: "truncated",
            message: "Draft truncated",
          },
        ],
      });
      const values = fieldPath.startsWith("client.")
        ? { client: { contracts: [{}, {}] } }
        : { contracts: [{}, {}] };
      const result = await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, values },
        context: createContext(),
        toolName: "fill_template",
      });
      expect(result.isError).toBe(true);
      expect(validationEnvelope(result)["issues"]).toEqual([
        {
          path: `values.${fieldPath.replace(".summary", "[1].summary")}`,
          reason: "missing",
          message: "Draft truncated",
        },
      ]);
      expect(recordTemplateFillMock).toHaveBeenCalledWith(
        expect.objectContaining({
          diagnostics: expect.objectContaining({
            unmatchedPlaceholders: [],
            aiFieldErrors: [expect.anything()],
          }),
        }),
      );
    }
  });

  test("save_filled_template does not persist after its caller disconnects", async () => {
    const controller = new AbortController();
    const request = new Request("http://localhost/mcp", {
      signal: controller.signal,
    });
    fillStoredTemplateDocxMock.mockImplementation(async () => {
      controller.abort();
      return {
        fileName: "lease.docx",
        file: testDocxFile(Buffer.from("filled docx")),
        unmatchedPlaceholders: [],
        unusedValues: [],
        clauseWarnings: [],
        aiFieldErrors: [],
        structureErrors: [],
        conditionDecisions: [],
      };
    });

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "disconnect-1",
        values: { "tenant.name": "ACME" },
      },
      context: { ...createContext(), request },
      toolName: "save_filled_template",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "Request cancelled before document persistence",
      },
    ]);
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
    expect(createEntityVersionFromBufferMock).not.toHaveBeenCalled();
    expect(recordTemplatePersistenceReceiptMock).not.toHaveBeenCalled();
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();
  });

  test("save_filled_template replays a durable idempotency receipt", async () => {
    claimTemplatePersistenceRequestMock.mockResolvedValue(
      Result.ok({
        status: "completed",
        result: {
          action: "create_document",
          entityId: "entity_existing",
          entityVersionId: "version_existing",
          fileName: "lease.docx",
          unmatchedPlaceholders: [],
          unusedValues: ["unused"],
          clauseWarnings: [],
          aiFieldErrors: [
            {
              field: "contracts[0].summary",
              reason: "generation-failed",
              message:
                "AI field generation failed. Retry or provide the value yourself.",
            },
          ],
        },
      }),
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "create-document-retry",
        values: { "tenant.name": "ACME" },
      },
      context: createContext({ workspaceStatus: "archived" }),
      toolName: "save_filled_template",
    });

    expect(parseToolPayload(result)).toEqual({
      action: "create_document",
      documentId: "entity_existing",
      versionId: "version_existing",
      // The wire carries each renamed id under its earlier key as well.
      entityId: "entity_existing",
      entityVersionId: "version_existing",
      fileName: "lease.docx",
      unmatchedPlaceholders: [],
      unusedValues: ["unused"],
      clauseWarnings: [],
      aiFieldErrors: [
        {
          field: "contracts[0].summary",
          reason: "generation-failed",
          message:
            "AI field generation failed. Retry or provide the value yourself.",
        },
      ],
    });
    expect(fillStoredTemplateDocxMock).not.toHaveBeenCalled();
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
  });

  test("save_filled_template does not render behind an active claim", async () => {
    claimTemplatePersistenceRequestMock.mockResolvedValue(
      Result.ok({ status: "pending" }),
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "concurrent-retry",
        values: { "tenant.name": "ACME" },
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "A save with this idempotency_key is still in progress; retry shortly",
      },
    ]);
    expect(fillStoredTemplateDocxMock).not.toHaveBeenCalled();
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
  });

  test("save_filled_template rejects an idempotency key reused for different input", async () => {
    claimTemplatePersistenceRequestMock.mockResolvedValue(
      Result.ok({ status: "conflict" }),
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "reused-key",
        values: { "tenant.name": "Different" },
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(validationEnvelope(result)).toMatchObject({
      code: "validation_error",
      message: "idempotency_key was already used for different input",
    });
    expect(fillStoredTemplateDocxMock).not.toHaveBeenCalled();
  });

  test("save_filled_template appends a version through the shared buffer service", async () => {
    fillStoredTemplateDocxMock.mockResolvedValue({
      conditionDecisions: [],
      fileName: "lease",
      file: testDocxFile(Buffer.from("filled docx v2")),
      unmatchedPlaceholders: ["signature"],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [
        {
          directive: "#if signature",
          message: "Missing closing directive",
          paragraphIndex: 4,
        },
      ],
    });
    createEntityVersionFromBufferMock.mockImplementation(
      async (input: PersistFilledVersionInput) => {
        const created = {
          status: "ok",
          entityId: ENTITY_ID,
          entityVersionId: "version_2",
          fieldId: "field_2",
          // The version is stored under the document's name.
          fileName: "Tenancy agreement.docx",
          versionNumber: 2,
        };
        await input.afterWrite(fakeTransaction, created);
        return Result.ok(created);
      },
    );

    const result = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "create-version-1",
        document_id: ENTITY_ID,
        values: { "tenant.name": "ACME" },
        // The fixture leaves {{signature}} unfilled, which the default mode
        // refuses to persist; this test is about the persistence path.
        completion_mode: "allow_partial",
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(createEntityVersionFromBufferMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        entityId: ENTITY_ID,
        fileName: "lease.docx",
        source: null,
        writePolicy: { type: "replace-current-file" },
        afterWrite: expect.any(Function),
      }),
    );
    expect(recordTemplateFillMock).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnostics: expect.objectContaining({
          structureErrors: [
            {
              directive: "#if signature",
              message: "Missing closing directive",
              paragraphIndex: 4,
            },
          ],
        }),
        entityId: ENTITY_ID,
        entityVersionId: "version_2",
        workspaceId: WORKSPACE_ID,
      }),
    );
    // The partial receipt names every blocking diagnostic, the directive the
    // renderer could not apply included, and a retry replays the same.
    const expectedReceipt = {
      action: "create_version",
      entityId: ENTITY_ID,
      entityVersionId: "version_2",
      versionNumber: 2,
      fileName: "Tenancy agreement.docx",
      completionStatus: "partial",
      unmatchedPlaceholders: ["signature"],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      undecidedConditions: [],
      structureErrors: [
        {
          directive: "#if signature",
          message: "Missing closing directive",
          paragraphIndex: 4,
        },
      ],
      unrestoredFields: [],
    };
    // The receipt keeps its storage names; the answer names ids as inputs
    // do, and the wire carries the earlier keys beside them.
    expect(parseToolPayload(result)).toEqual({
      ...expectedReceipt,
      documentId: expectedReceipt.entityId,
      versionId: expectedReceipt.entityVersionId,
    });
    expect(recordTemplatePersistenceReceiptMock).toHaveBeenCalledWith(
      expect.objectContaining({ result: expectedReceipt }),
    );
  });

  test("save_filled_template fingerprints every argument except the idempotency key", async () => {
    // The fingerprint decides whether a reused key replays a receipt or
    // reports a conflict, so it must cover the whole request. A field left out
    // of it lets a key answer a question it was never asked: an allow_partial
    // save replaying as success for a later require_complete retry.
    fillStoredTemplateDocxMock.mockResolvedValue({
      conditionDecisions: [],
      fileName: "lease",
      file: testDocxFile(Buffer.from("filled docx")),
      unmatchedPlaceholders: [],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [],
    });
    createEntityVersionFromBufferMock.mockImplementation(
      async (input: PersistFilledVersionInput) => {
        const created = {
          status: "ok",
          entityId: ENTITY_ID,
          entityVersionId: "version_3",
          fieldId: "field_3",
          fileName: "lease.docx",
          versionNumber: 3,
        };
        await input.afterWrite(fakeTransaction, created);
        return Result.ok(created);
      },
    );

    const args = {
      action: "create_version",
      template_id: TEMPLATE_ID,
      matter_id: WORKSPACE_ID,
      idempotency_key: "fingerprint-1",
      document_id: ENTITY_ID,
      values: { "tenant.name": "ACME" },
      completion_mode: "allow_partial",
    } as const;
    await handleMcpToolCall({
      args,
      context: createContext(),
      toolName: "save_filled_template",
    });

    const fingerprinted = fingerprintTemplatePersistenceRequestMock.mock.calls
      .at(0)
      ?.at(0);
    if (!isRecord(fingerprinted)) {
      throw new Error("Expected fingerprinted request arguments");
    }
    // Both directions: every argument but the key is fingerprinted, and the
    // key itself never is (it is the lookup, not part of the identity).
    expect(
      Object.keys(args)
        .filter((key) => key !== "idempotency_key")
        .toSorted()
        .every((key) => key in fingerprinted),
    ).toBe(true);
    expect("idempotency_key" in fingerprinted).toBe(false);
    expect(fingerprinted["completion_mode"]).toBe("allow_partial");
  });

  test("save_filled_template refuses to persist a document with live placeholders", async () => {
    // The persisting tool cannot be laxer than the transient one: an unfilled
    // {{placeholder}} would otherwise reach a matter as document text.
    fillStoredTemplateDocxMock.mockResolvedValue({
      conditionDecisions: [],
      fileName: "lease",
      file: testDocxFile(Buffer.from("filled docx")),
      unmatchedPlaceholders: ["signature", "landlord.name"],
      unusedValues: [],
      clauseWarnings: [],
      aiFieldErrors: [],
      structureErrors: [],
    });

    const result = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "incomplete-1",
        document_id: ENTITY_ID,
        values: { "tenant.name": "ACME" },
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(validationEnvelope(result)).toMatchObject({
      code: "validation_error",
      message:
        "Template fill incomplete; unmatched placeholders: signature, landlord.name",
    });
    expect(createEntityVersionFromBufferMock).not.toHaveBeenCalled();
    // The key stays reusable: nothing was written under it.
    expect(releaseTemplatePersistenceClaimMock).toHaveBeenCalled();
  });

  test("save_filled_template validates its destination before filling", async () => {
    const missingEntity = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "missing-entity-1",
        values: {},
      },
      context: createContext(),
      toolName: "save_filled_template",
    });
    const archived = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "archived-1",
        values: {},
      },
      context: createContext({ workspaceStatus: "archived" }),
      toolName: "save_filled_template",
    });
    const forbidden = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "forbidden-1",
        values: {},
      },
      context: createContext({ memberRole: "intern" }),
      toolName: "save_filled_template",
    });
    const malformedTemplate = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: "not-a-uuid",
        matter_id: WORKSPACE_ID,
        idempotency_key: "malformed-template-1",
        values: {},
      },
      context: createContext(),
      toolName: "save_filled_template",
    });
    const malformedParent = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "malformed-parent-1",
        parent_id: "not-a-uuid",
        values: {},
      },
      context: createContext(),
      toolName: "save_filled_template",
    });
    const malformedEntity = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "malformed-entity-1",
        document_id: "not-a-uuid",
        values: {},
      },
      context: createContext(),
      toolName: "save_filled_template",
    });

    expect(missingEntity.isError).toBe(true);
    expect(validationEnvelope(missingEntity)).toMatchObject({
      code: "validation_error",
    });
    expect(archived.isError).toBe(true);
    expect(archived.content.at(0)).toMatchObject({
      type: "text",
      text: "Matter is archived; unarchive it first",
    });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.content).toEqual(roleDenied("save_filled_template"));
    expect(validationEnvelope(malformedTemplate)).toMatchObject({
      code: "validation_error",
    });
    expect(validationEnvelope(malformedParent)).toMatchObject({
      code: "validation_error",
    });
    expect(validationEnvelope(malformedEntity)).toMatchObject({
      code: "validation_error",
    });
    expect(fillStoredTemplateDocxMock).not.toHaveBeenCalled();
  });

  test("save_filled_template preflights persisted targets before fill work", async () => {
    const invalidTargets = createScopedDb([], {
      [MISSING_FOLDER_ID]: null,
      [NON_FOLDER_ID]: { kind: "document" },
      [MISSING_VERSION_ID]: null,
      [READ_ONLY_VERSION_ID]: {
        currentVersionId: "version_1",
        readOnly: true,
        currentVersion: { fields: [{ content: { type: "file" } }] },
      },
      [NON_FILE_VERSION_ID]: {
        currentVersionId: "version_1",
        readOnly: false,
        currentVersion: { fields: [{ content: { type: "text" } }] },
      },
    });
    const context = createContext({ scopedDb: invalidTargets });

    const missingParent = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "missing-parent-1",
        parent_id: MISSING_FOLDER_ID,
        values: {},
      },
      context,
      toolName: "save_filled_template",
    });
    const nonFolderParent = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "non-folder-1",
        parent_id: NON_FOLDER_ID,
        values: {},
      },
      context,
      toolName: "save_filled_template",
    });
    const missingVersionTarget = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "missing-version-1",
        document_id: MISSING_VERSION_ID,
        values: {},
      },
      context,
      toolName: "save_filled_template",
    });
    const readOnlyVersionTarget = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "read-only-1",
        document_id: READ_ONLY_VERSION_ID,
        values: {},
      },
      context,
      toolName: "save_filled_template",
    });
    const nonFileVersionTarget = await handleMcpToolCall({
      args: {
        action: "create_version",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "non-file-1",
        document_id: NON_FILE_VERSION_ID,
        values: {},
      },
      context,
      toolName: "save_filled_template",
    });

    expect(missingParent.content.at(0)).toMatchObject({
      text: "Parent entity not found in this matter",
    });
    expect(nonFolderParent.content.at(0)).toMatchObject({
      text: "Parent entity must be a folder",
    });
    expect(missingVersionTarget.content.at(0)).toMatchObject({
      text: "Entity not found",
    });
    expect(readOnlyVersionTarget.content.at(0)).toMatchObject({
      text: "Entity is read-only",
    });
    expect(nonFileVersionTarget.content.at(0)).toMatchObject({
      text: "Entity has no file field",
    });
    expect(fillStoredTemplateDocxMock).not.toHaveBeenCalled();
  });

  test("save_filled_template preflights workspace capacity before fill work", async () => {
    const fullWorkspace = createScopedDb([], {}, LIMITS.entitiesCount);

    const result = await handleMcpToolCall({
      args: {
        action: "create_document",
        template_id: TEMPLATE_ID,
        matter_id: WORKSPACE_ID,
        idempotency_key: "full-workspace-1",
        values: {},
      },
      context: createContext({ scopedDb: fullWorkspace }),
      toolName: "save_filled_template",
    });

    expect(result.content.at(0)).toMatchObject({
      text: "Entities limit reached",
    });
    expect(fillStoredTemplateDocxMock).not.toHaveBeenCalled();
    expect(createEntityFromBufferMock).not.toHaveBeenCalled();
  });

  test("create_template validates the DOCX and returns the new template id", async () => {
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({
        id: "tmpl_new",
        name: "Alfa s.r.o.",
        fieldCount: 3,
      });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Alfa s.r.o." }),
    );

    const docxBase64 = await makeValidDocxBase64();
    const result = await handleMcpToolCall({
      args: { name: "Alfa s.r.o.", docx_base64: docxBase64 },
      context: createContext(),
      toolName: "create_template",
    });

    expect(createStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Alfa s.r.o.",
        fileName: "Alfa s.r.o.docx",
        organizationId: toSafeId<"organization">("org_1"),
      }),
    );
    // The id and the field count, then the describe payload list_templates'
    // detail mode serves, so the agent can configure the fields it just
    // created without a second round trip.
    expect(parseToolPayload(result)).toEqual({
      templateId: "tmpl_new",
      fieldCount: 3,
      name: "Alfa s.r.o.",
      fields: [],
      conditions: [],
      computed: [],
      arrays: [],
      warnings: [],
      // The next call, spelled out: nothing to configure on an empty
      // template, but the shape is there to copy.
      configure: { template_id: "tmpl_new", fields: [] },
    });
    expect(describeStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: "tmpl_new" }),
    );
  });

  test("create_template reports marker authoring warnings with the created template", async () => {
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ id: "tmpl_new", name: "POA", fieldCount: 2 });
    });
    // Warnings ride on the describe payload: one producer computes them for
    // create, configure and list_templates alike, so the three cannot report
    // different advice about the same document.
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({
        name: "POA",
        warnings: [
          {
            code: "unaliased_item_path",
            path: "name",
            message:
              "{{name}} inside {% for attorney in attorneys %} is not item-scoped",
            hint: "Write {{ attorney.name }}.",
          },
          {
            code: "legacy_marker",
            path: "{{#endeach}}",
            message: "{{#endeach}} is not a directive",
            hint: "Close the loop with {% endfor %}.",
          },
        ],
      }),
    );

    const result = await handleMcpToolCall({
      args: {
        name: "POA",
        docx_base64: await makeValidDocxBase64([
          "{% for attorney in attorneys %}",
          "{{name}}",
          "{{#endeach}}",
        ]),
      },
      context: createContext(),
      toolName: "create_template",
    });

    // The create still happens: warnings advise, they never block.
    expect(createStoredTemplateMock).toHaveBeenCalledTimes(1);
    expect(parseToolPayload(result)).toMatchObject({
      templateId: "tmpl_new",
      warnings: [
        { code: "unaliased_item_path", path: "name" },
        { code: "legacy_marker", path: "{{#endeach}}" },
      ],
    });
  });

  test("create_template reads the DOCX from a host file reference", async () => {
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ id: "tmpl_hosted", name: "NDA", fieldCount: 1 });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "NDA" }),
    );
    const bytes = await makeValidDocxBytes();
    safeOutboundFetchBytesMock.mockResolvedValue(hostFileResponse(bytes));

    const result = await handleMcpToolCall({
      args: { name: "NDA", file: HOST_FILE_REFERENCE },
      context: createOutboundContext(),
      toolName: "create_template",
    });

    // Same SSRF-vetted fetch and byte ceiling the document upload uses.
    expect(safeOutboundFetchBytesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        maxBytes: FILE_SIZE_LIMIT_BYTES.document,
        url: HOST_FILE_REFERENCE.download_url,
      }),
    );
    // The downloaded bytes reach the same create path the base64 branch uses.
    expect(createStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "NDA",
        fileName: "NDA.docx",
      }),
    );
    const created = createStoredTemplateMock.mock.calls.at(0)?.at(0);
    expect(
      Buffer.from(
        asTestRaw<{ file: { bytes: ArrayBuffer } }>(created).file.bytes,
      ).equals(Buffer.from(bytes)),
    ).toBe(true);
    expect(parseToolPayload(result)).toMatchObject({
      templateId: "tmpl_hosted",
      fieldCount: 1,
      name: "NDA",
      warnings: [],
    });
  });

  test("create_template stops before a host-file download without a permit", async () => {
    const result = await handleMcpToolCall({
      args: { name: "NDA", file: HOST_FILE_REFERENCE },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)["code"]).toBe("permission_denied");
    expect(safeOutboundFetchBytesMock).not.toHaveBeenCalled();
  });

  test("create_template rejects host-file bytes that are not a DOCX", async () => {
    safeOutboundFetchBytesMock.mockResolvedValue(
      hostFileResponse(new TextEncoder().encode("not a docx")),
    );

    const result = await handleMcpToolCall({
      args: { name: "NDA", file: HOST_FILE_REFERENCE },
      context: createOutboundContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      { path: "file", message: expect.any(String), reason: "not_admitted" },
    ]);
    // The bytes were never retyped, so the hint points at the attachment
    // rather than at base64 encoding.
    expect(error["hint"]).toContain("attached file");
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template reports a host file it cannot download", async () => {
    safeOutboundFetchBytesMock.mockResolvedValue(
      Result.err(new Error("blocked")),
    );

    const result = await handleMcpToolCall({
      args: { name: "NDA", file: HOST_FILE_REFERENCE },
      context: createOutboundContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["message"]).toBe("The attached file could not be downloaded");
    expect(error["issues"]).toEqual([
      {
        path: "file",
        message: "The attached file could not be downloaded",
        reason: "not_admitted",
      },
    ]);
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template rejects an invalid DOCX before inserting", async () => {
    const result = await handleMcpToolCall({
      args: {
        name: "NDA",
        docx_base64: Buffer.from("not a docx").toBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "docx_base64",
        message: expect.any(String),
        reason: "not_admitted",
      },
    ]);
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template refuses a DOCX the upload scan rejects before storing it", async () => {
    const result = await handleMcpToolCall({
      args: {
        name: "NDA",
        docx_base64: await makeAttachedTemplateDocxBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "docx_base64",
        reason: "not_admitted",
        message: expect.stringContaining("ooxml_attached_template"),
      },
    ]);
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template refuses a rejected DOCX as a new version too", async () => {
    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
        docx_base64: await makeAttachedTemplateDocxBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(validationEnvelope(result)["code"]).toBe("validation_error");
    expect(writeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template blames the encoding, not the file, when the archive will not open", async () => {
    // The failure a model-driven client actually produces: the payload is
    // well-formed base64 but decodes to bytes that are no longer a readable
    // archive.
    const truncated = Buffer.from(
      await storedZip({
        "word/document.xml": `<w:document xmlns:w="${W_NS}"/>`,
      }),
    ).subarray(0, 24);

    const result = await handleMcpToolCall({
      args: { name: "NDA", docx_base64: truncated.toBase64() },
      context: createContext(),
      toolName: "create_template",
    });

    const error = validationEnvelope(result);
    const hint = error["hint"];
    expect(hint).toContain("does not decode to the original archive");
    expect(hint).toContain("do not strip parts out of it");
    // The parts the reproduced failure actually lost.
    expect(hint).toContain("styles.xml");
    // The old hint ("ensure it decodes to a valid .docx") is what invited the
    // agent to shrink the file until the call went through.
    expect(hint).not.toContain("Ensure 'docx_base64' decodes to a valid");
    // One prefix, not "Invalid DOCX file: Invalid DOCX: …".
    expect(String(error["message"]).match(/Invalid DOCX/gu)).toHaveLength(1);
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template hints per failure: a readable archive missing the main part is not an encoding problem", async () => {
    const withoutDocumentXml = Buffer.from(
      await storedZip({ "word/styles.xml": "<styles/>" }),
    );

    const result = await handleMcpToolCall({
      args: {
        name: "NDA",
        docx_base64: withoutDocumentXml.toBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    const error = validationEnvelope(result);
    expect(error["hint"]).toContain("no 'word/document.xml'");
    expect(error["hint"]).not.toContain("does not decode");
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template hints per failure: an archive past the unpack bounds is not an encoding problem", async () => {
    const zip = new ZipArchive();
    zip.set("word/document.xml", `<w:document xmlns:w="${W_NS}"/>`);
    for (let index = 0; index < DOCX_MAX_ENTRIES; index += 1) {
      zip.set(`word/media/${String(index)}.bin`, "x");
    }
    // Thousands of entries outgrow the inline base64 frame, so this archive
    // arrives the way a large template does: as a host file reference.
    safeOutboundFetchBytesMock.mockResolvedValue(
      hostFileResponse(await zip.generate({ compression: "store" })),
    );

    const result = await handleMcpToolCall({
      args: { name: "NDA", file: HOST_FILE_REFERENCE },
      context: createOutboundContext(),
      toolName: "create_template",
    });

    const error = validationEnvelope(result);
    expect(error["hint"]).toContain("entry-count or decompressed-size limit");
    // These bytes arrived intact, so retransmission advice would send the
    // caller after a fault that is not there.
    expect(error["hint"]).toContain("reattaching the same file will not help");
    expect(error["hint"]).not.toContain("does not decode");
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template hints per failure: unparseable document XML is not an encoding problem", async () => {
    const malformed = Buffer.from(
      await storedZip({
        "word/document.xml": `<w:document xmlns:w="${W_NS}"><w:body><w:p></w:document>`,
      }),
    );

    const result = await handleMcpToolCall({
      args: { name: "NDA", docx_base64: malformed.toBase64() },
      context: createContext(),
      toolName: "create_template",
    });

    const error = validationEnvelope(result);
    expect(error["hint"]).toContain("is not well-formed XML");
    expect(error["hint"]).toContain("do not edit its XML by hand");
    expect(error["hint"]).not.toContain("does not decode");
    expect(String(error["message"])).toContain("Malformed document.xml");
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template with a template_id publishes a new version", async () => {
    writeStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({
        row: { id: TEMPLATE_ID, name: "NDA", fieldCount: 4, updatedAt: null },
        manifest: { version: 1, fields: [] },
      });
    });
    describeStoredTemplateMock.mockResolvedValue(describedTemplate());

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
        docx_base64: await makeValidDocxBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBeFalsy();
    // A new version, never a second template: the writer owns the S3 write and
    // the version increment.
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
    expect(writeStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: TEMPLATE_ID,
        mode: {
          type: "new-version",
          expectedUpdatedAt: new Date(0).toISOString(),
        },
        editorId: toSafeId<"user">("user_1"),
      }),
    );
    expect(parseToolPayload(result)).toMatchObject({
      templateId: TEMPLATE_ID,
      fieldCount: 4,
    });
  });

  test("create_template with a template_id and only a name renames it", async () => {
    renameStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ id: TEMPLATE_ID, name: "Renamed", fieldCount: 2 });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Renamed" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
        name: "Renamed",
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBeFalsy();
    // A rename is metadata: it must not mint a version of the same bytes.
    expect(writeStoredTemplateMock).not.toHaveBeenCalled();
    expect(
      TEMPLATE_TOOL_SET.definitions.find(
        ({ name }) => name === "create_template",
      )?.annotations.destructiveHint,
    ).toBe(true);
    expect(renameStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: TEMPLATE_ID, name: "Renamed" }),
    );
    expect(parseToolPayload(result)).toMatchObject({
      templateId: TEMPLATE_ID,
      name: "Renamed",
    });
  });

  /**
   * An id the organization does not own must be a `not_found`, never a silent
   * create and never a reach into another tenant's template. The writer
   * resolves the template under the caller's organization, so a foreign id is
   * indistinguishable from a missing one, which is the point.
   */
  test("create_template with an unknown template_id is not found, and creates nothing", async () => {
    writeStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.err(
        new HandlerError({ status: 404, message: "Template not found" }),
      );
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: UNKNOWN_TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
        name: "NDA",
        docx_base64: await makeValidDocxBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)["code"]).toBe("not_found");
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template renaming an unknown template_id is not found, and creates nothing", async () => {
    renameStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.err(
        new HandlerError({ status: 404, message: "Template not found" }),
      );
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: UNKNOWN_TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
        name: "Renamed",
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    expect(validationEnvelope(result)["code"]).toBe("not_found");
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
    expect(writeStoredTemplateMock).not.toHaveBeenCalled();
  });

  /**
   * A model that fills every property invents a `template_id`: one wrote
   * `00000000-0000-0000-0000-000000000000` beside a name and a document. On a
   * write that id decides between updating a template and creating one, so a
   * placeholder there is asked about: never a silent create, and never an
   * update of a record nobody named.
   */
  test("create_template with a placeholder template_id asks, and writes nothing", async () => {
    const result = await handleMcpToolCall({
      args: {
        template_id: "00000000-0000-0000-0000-000000000000",
        name: "NDA",
        docx_base64: await makeValidDocxBase64(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      expect.objectContaining({ path: "template_id" }),
    ]);
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
    expect(writeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template requires the opened version before renaming", async () => {
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, name: "Renamed" },
      context: createContext(),
      toolName: "create_template",
    });
    expect(parseToolPayload(result)).toMatchObject({
      error: {
        code: "validation_error",
        issues: [{ path: "expected_updated_at" }],
      },
    });
    expect(renameStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template with a template_id and nothing to change is refused", async () => {
    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
      },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    expect(writeStoredTemplateMock).not.toHaveBeenCalled();
    expect(renameStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template needs template:create, publishing over one needs template:update", async () => {
    // The tool checks the permission the call needs, not the union of both:
    // an editor who may update a template must not gain the right to create.
    const creating = await handleMcpToolCall({
      args: { name: "NDA", docx_base64: await makeValidDocxBase64() },
      context: createContext({ memberRole: "intern" }),
      toolName: "create_template",
    });
    expect(creating.isError).toBe(true);
    expect(creating.content).toEqual(roleDenied("create_template"));
    expect(createStoredTemplateMock).not.toHaveBeenCalled();

    const publishing = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        expected_updated_at: new Date(0).toISOString(),
        docx_base64: await makeValidDocxBase64(),
      },
      context: createContext({ memberRole: "intern" }),
      toolName: "create_template",
    });
    expect(publishing.isError).toBe(true);
    expect(publishing.content).toEqual(roleDenied("create_template"));
    expect(writeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template forbids members without template:create permission", async () => {
    const result = await handleMcpToolCall({
      args: {
        name: "NDA",
        docx_base64: Buffer.from("PK").toBase64(),
      },
      context: createContext({ memberRole: "intern" }),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual(roleDenied("create_template"));
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template surfaces the create service's rejection with the entries it names", async () => {
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Template name is already taken.",
          issues: [
            { path: "name", message: "Template name is already taken." },
          ],
        }),
      );
    });

    const result = await handleMcpToolCall({
      args: { name: "NDA", docx_base64: await makeValidDocxBase64() },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    // The rejection reaches the agent as the structured envelope, naming the
    // input it sent — not as one line of bare prose it would have to parse.
    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "name",
        message: "Template name is already taken.",
        reason: "not_admitted",
      },
    ]);
    expect(describeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("configure_template_fields passes a validated field entry (incl. a lookup source) to the service", async () => {
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            label: "Company",
            input_type: "text",
            required: true,
            source: {
              type: "lookup",
              registry: "krs",
              formats: [
                { key: "default", template: "[name], KRS [krs]" },
                { key: "address", template: "[seat]" },
              ],
            },
          },
        ],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBeFalsy();
    // Every named format survives the wire-to-manifest mapping: a dropped one
    // leaves its {{company.address}} marker unfilled at render time.
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [
          expect.objectContaining({
            path: "company",
            lookup: {
              registry: "krs",
              formats: [
                { key: "default", template: "[name], KRS [krs]" },
                { key: "address", template: "[seat]" },
              ],
            },
          }),
        ],
      }),
    );
  });

  test("configure_template_fields accepts a public registry without jurisdiction approval and warns only about an unplaced format", async () => {
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({
        name: "Company POA",
        warnings: [
          {
            code: "unmatched_lookup_format",
            path: "company.address",
            message: "No {{company.address}} marker places this format",
            hint: "Place the marker or drop the format.",
          },
        ],
      }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            input_type: "text",
            source: {
              type: "lookup",
              registry: "krs",
              formats: [
                { key: "default", template: "[name], KRS [krs]" },
                { key: "address", template: "[seat]" },
              ],
            },
          },
        ],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(configureTemplateFieldsMock).toHaveBeenCalledTimes(1);
    expect(parseToolPayload(result)).toMatchObject({
      warnings: [{ code: "unmatched_lookup_format", path: "company.address" }],
    });
  });

  /**
   * Run a configure call whose entries the schema refuses, and read back the
   * per-entry issues. The call itself succeeds: only the entries the schema
   * named are dropped, so a caller that got one property wrong still learns
   * which one, and keeps whatever else it sent.
   */
  const configureEntryIssues = async (
    fields: readonly Record<string, unknown>[],
  ) => {
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, fields },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "configure_template_fields",
        "sends entries the schema refuses",
      ),
    });
    expect(result.isError).toBeFalsy();
    const payload = asTestRaw<{
      issues: { path: string; index: number; message: string }[];
    }>(parseToolPayload(result));
    return payload.issues;
  };

  test("configure_template_fields refuses an entry whose path it cannot read", async () => {
    // Without a usable path there is no field to configure, so the entry as a
    // whole is the smallest thing that can be refused.
    const issues = await configureEntryIssues([{ path: 7, label: "Fee" }]);

    expect(issues).toMatchObject([{ path: "fields.0", index: 0 }]);
  });

  test("configure_template_fields reports a second source beside the one it declared", async () => {
    // Two derived sources on one field used to be a runtime conflict between
    // six optionals. `source` is one property with one `type`, so the second
    // source is not a conflicting key but an unknown one, rejected on the
    // branch the caller picked.
    const issues = await configureEntryIssues([
      {
        path: "company",
        source: {
          type: "lookup",
          registry: "krs",
          prompt: "Draft the company details",
        },
      },
    ]);

    expect(issues).toMatchObject([{ path: "fields.0", index: 0 }]);
  });

  test("configure_template_fields reports an ai source that is neither a draft nor an adaptation", async () => {
    // The one contradiction the union can still spell: AI drafting the value
    // and AI rewriting the entered value are separate sources in the manifest.
    // The rejection has to say which property is at fault and on which entry.
    const issues = await configureEntryIssues([
      {
        path: "company",
        source: {
          type: "ai",
          prompt: "Draft the company details",
          adapt: true,
        },
      },
    ]);

    const conflict = issues.at(0);
    expect(conflict?.path).toBe("fields.0");
    expect(conflict?.message).toContain("prompt");
    expect(conflict?.message).toContain("adapt");
  });

  test("configure_template_fields drops a retired property and configures the rest of the entry", async () => {
    // A strict-schema client fills every property it can see, so a key this
    // surface no longer declares costs that key and not the field.
    const issues = await configureEntryIssues([
      {
        path: "property_address",
        label: "Address",
        parts: [{ key: "street", input_type: "text" }],
        format: "{{street}}",
      },
    ]);

    expect(issues).toMatchObject([
      { path: "fields.0.parts", index: 0 },
      { path: "fields.0.format", index: 0 },
    ]);
    for (const issue of issues) {
      expect(issue.message).toContain("is not a property of a field entry");
    }
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [{ path: "property_address", label: "Address" }],
      }),
    );
  });

  test("configure_template_fields drops a maximum of 0 and keeps a real one", async () => {
    // The same strict-schema client writes a typed placeholder for every
    // constraint it is not setting. A maximum of 0 admits nothing, so the
    // property rejects it and the entry keeps everything else it decided;
    // a maximum that constrains something is untouched.
    const issues = await configureEntryIssues([
      {
        path: "attorneys",
        label: "Attorneys",
        validation: {
          min: 0,
          max: 0,
          min_length: 0,
          max_length: 0,
          min_items: 0,
          max_items: 0,
        },
      },
      { path: "fee", validation: { max_items: 3 } },
    ]);

    expect(issues).toMatchObject([
      { path: "fields.0.validation.max_length", index: 0 },
      { path: "fields.0.validation.max_items", index: 0 },
    ]);
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [
          {
            path: "attorneys",
            label: "Attorneys",
            validation: { min: 0, max: 0, minLength: 0, minItems: 0 },
          },
          { path: "fee", validation: { maxItems: 3 } },
        ],
      }),
    );
  });

  test("configure_template_fields drops the refused constraint, not its siblings", async () => {
    // The issue names a leaf, so that is what it costs: a pattern the caller
    // meant is not collateral damage of a maximum it did not.
    const issues = await configureEntryIssues([
      {
        path: "invoice_number",
        validation: { pattern: "^\\d+$", max_items: 0 },
      },
    ]);

    expect(issues).toMatchObject([
      { path: "fields.0.validation.max_items", index: 0 },
    ]);
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [{ path: "invoice_number", validation: { pattern: "^\\d+$" } }],
      }),
    );
  });

  test("configure_template_fields drops a whole list rather than renumbering it", async () => {
    // Removing one item out of a list the caller sent would silently shift
    // the rest, so the walk stops at the nearest object property.
    const issues = await configureEntryIssues([
      { path: "governing_law", options: ["Czech law", 7] },
    ]);

    expect(issues).toMatchObject([{ path: "fields.0.options", index: 0 }]);
  });

  test("configure_template_fields drops a condition that reads only its own field", async () => {
    // "Show this input when it is true" cannot be answered: the input has to
    // be shown first. The entry means the plain question, so the condition is
    // dropped and the rest of the entry — a decision property normally costs
    // the whole entry — still configures the field.
    const issues = await configureEntryIssues([
      {
        path: "expenses_reimbursed",
        label: "Expenses reimbursed",
        input_type: "boolean",
        source: { type: "condition", expression: "expenses_reimbursed" },
      },
      {
        path: "expense_cap",
        source: { type: "condition", expression: "expenses_reimbursed" },
      },
    ]);

    expect(issues).toMatchObject([{ path: "fields.0.source", index: 0 }]);
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [
          {
            path: "expenses_reimbursed",
            label: "Expenses reimbursed",
            inputType: "boolean",
          },
          { path: "expense_cap", condition: "expenses_reimbursed" },
        ],
      }),
    );
  });

  test("configure_template_fields still refuses an entry whose source is unreadable", async () => {
    // `source` decides WHO fills the field, so no part of it is dropped on
    // its own however deep the schema's objection sits.
    const issues = await configureEntryIssues([
      {
        path: "company",
        source: {
          type: "lookup",
          registry: "krs",
          formats: [
            { key: "name", template: "[name]" },
            { key: "krs", template: 7 },
          ],
        },
      },
    ]);

    expect(issues).toMatchObject([{ path: "fields.0", index: 0 }]);
  });

  test("configure_template_fields reads a null-padded field entry as a plain text field", async () => {
    // GPT-family clients send `null` for every optional property they are not
    // setting. Null is absence here: without that, this entry reads as a
    // composite field with a null source and a null date format rather than
    // the plain text field it is.
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(describedTemplate());

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "name",
            label: "Client name",
            hint: null,
            input_type: null,
            options: null,
            validation: { required: true, min_length: null, pattern: null },
            required: null,
            options_from: null,
            source: null,
            date_format: null,
          },
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "configure_template_fields",
        "sends null for optional entry properties",
      ),
    });

    expect(result.isError).not.toBe(true);
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [
          {
            path: "name",
            label: "Client name",
            validation: { required: true },
          },
        ],
      }),
    );
  });

  test("configure_template_fields names a misspelled key rather than swallowing it", async () => {
    // Null is absence only for a property the surface declares: a key it does
    // not declare is dropped on its own and named, so `lable` is neither a
    // silently accepted typo nor a refusal of the field it meant to label.
    for (const entry of [
      { path: "name", lable: null },
      { path: "fee", lable: "Misspelled label" },
    ]) {
      const issues = await configureEntryIssues([entry]);

      expect(issues).toMatchObject([
        {
          path: "fields.0.lable",
          index: 0,
          message: "`lable` is not a property of a field entry.",
        },
      ]);
    }
  });

  test("configure_template_fields applies the overlay and returns the updated fields", async () => {
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({
        issues: [],
        manifest: { version: 1, fields: [] },
      });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({
        name: "Company POA",
        fields: [
          {
            path: "company",
            label: "Company",
            inputType: "text",
            visibleWhen: null,
            required: true,
            hint: null,
            options: null,
            lookup: {
              registry: "krs",
              formats: [{ key: "default", template: "[name], KRS [krs]" }],
            },
            validation: null,
            source: null,
            aiSeesDocument: false,
            aiPrompt: null,
            aiAdapt: false,
            optionsFrom: null,
            dateFormat: null,
          },
        ],
      }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            source: {
              type: "lookup",
              registry: "krs",
              formats: [{ key: "default", template: "[name], KRS [krs]" }],
            },
          },
        ],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBeFalsy();
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: TEMPLATE_ID,
        organizationId: toSafeId<"organization">("org_1"),
        fields: [
          expect.objectContaining({
            path: "company",
            lookup: expect.objectContaining({ registry: "krs" }),
          }),
        ],
      }),
    );
    // The tool echoes the list_templates detail shape so detail → configure round-trips.
    expect(parseToolPayload(result)).toMatchObject({
      name: "Company POA",
      fields: [
        expect.objectContaining({
          path: "company",
          source: {
            type: "lookup",
            registry: "krs",
            formats: [{ key: "default", template: "[name], KRS [krs]" }],
          },
        }),
      ],
    });
    expect(describeStoredTemplateMock).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: TEMPLATE_ID }),
    );
  });

  describe("configure_template_fields compares a stated condition with the document", () => {
    const conditionedField = (
      path: string,
      visibleWhen: string | null,
    ): DescribedTemplateSuccess["fields"][number] => ({
      path,
      label: null,
      inputType: "text",
      visibleWhen,
      required: false,
      hint: null,
      options: null,
      lookup: null,
      validation: null,
      source: null,
      aiSeesDocument: false,
      aiPrompt: null,
      aiAdapt: false,
      optionsFrom: null,
      dateFormat: null,
    });

    const describeConditionedTemplate = () => {
      configureTemplateFieldsMock.mockImplementation(async function* () {
        yield* [];
        return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
      });
      describeStoredTemplateMock.mockResolvedValue(
        describedTemplate({
          fields: [
            conditionedField("company", "type == 'corp'"),
            conditionedField("signed_on", null),
          ],
        }),
      );
    };

    const configureConditions = async (
      fields: RegisteredMcpToolInput<"configure_template_fields">["fields"],
    ) => {
      describeConditionedTemplate();
      return await handleMcpToolCall({
        args: { template_id: TEMPLATE_ID, fields },
        context: createContext(),
        toolName: "configure_template_fields",
      });
    };

    const configuredPaths = (): unknown => {
      const input: unknown = configureTemplateFieldsMock.mock.lastCall?.[0];
      const fields = isRecord(input) ? input["fields"] : undefined;
      return Array.isArray(fields)
        ? fields.map((field: unknown) =>
            isRecord(field) ? field["path"] : undefined,
          )
        : undefined;
    };

    test("an entry stating the document's condition, or none for a field under none, is applied", async () => {
      const result = await configureConditions([
        { path: "company", label: "Company", visible_when: "type == 'corp'" },
        { path: "signed_on", label: "Signed on", visible_when: null },
      ]);

      expect(result.isError).toBeFalsy();
      expect(configuredPaths()).toEqual(["company", "signed_on"]);
      expect(parseToolPayload(result)).toEqual(
        expect.objectContaining({ issues: [] }),
      );
    });

    test("a described field sent back under the previous release's key is applied", async () => {
      describeConditionedTemplate();
      const result = await handleMcpToolCall({
        args: {
          template_id: TEMPLATE_ID,
          fields: [
            {
              path: "company",
              label: "Company",
              visibleWhen: "type == 'corp'",
            },
            {
              path: "signed_on",
              label: "Signed on",
              visible_when: null,
              visibleWhen: null,
            },
          ],
        },
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "configure_template_fields",
          "checks the retired visibleWhen alias",
        ),
      });

      expect(result.isError).toBeFalsy();
      expect(configuredPaths()).toEqual(["company", "signed_on"]);
    });

    test("a path the description does not list is left to the configuration to report", async () => {
      const result = await configureConditions([
        { path: "compnay", label: "Company", visible_when: "type == 'corp'" },
      ]);

      expect(result.isError).toBeFalsy();
      expect(configuredPaths()).toEqual(["compnay"]);
      expect(parseToolPayload(result)).toEqual(
        expect.objectContaining({ issues: [] }),
      );
    });

    test.each([
      {
        change: "a changed condition",
        entry: {
          path: "company",
          label: "Company",
          visible_when: "type == 'llc'",
        },
        stated: "the document puts this field under `type == 'corp'`",
      },
      {
        // A strict client sends every declared key, so its null states "no
        // condition" and is compared like any other.
        change: "a strict client's null on a conditioned field",
        entry: { path: "company", label: "Company", visible_when: null },
        stated: "the document puts this field under `type == 'corp'`",
      },
      {
        change: "a condition added to a field under none",
        entry: {
          path: "signed_on",
          label: "Signed on",
          visible_when: "signed",
        },
        stated: "the document puts this field under no condition",
      },
    ])(
      "$change is reported and the entry is not applied",
      async ({ entry, stated }) => {
        const result = await configureConditions([
          { path: "other", label: "Other" },
          entry,
        ]);

        expect(result.isError).toBeFalsy();
        expect(configuredPaths()).toEqual(["other"]);
        expect(parseToolPayload(result)).toEqual(
          expect.objectContaining({
            issues: [
              {
                path: "fields.1.visible_when",
                index: 1,
                message: `The entry was not applied: ${stated}.`,
                hint: "A field's condition is the `{% if %}` around its marker: edit it in the template document. To configure the rest of the entry, send the described condition.",
              },
            ],
          }),
        );
      },
    );
  });

  /**
   * A strict tool-schema client must send every declared property, so it sends
   * `null` for the ones it is not setting. Both authoring tools have to read
   * those nulls as omissions, or a field entry collides with the source rules
   * and a create collides with the one-document-source rule.
   */
  test("configure_template_fields accepts a strict client's nulls for the properties it does not set", async () => {
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            label: "Company",
            hint: null,
            input_type: "text",
            options: null,
            validation: null,
            required: true,
            options_from: null,
            source: null,
            date_format: null,
          },
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "configure_template_fields",
        "sends a strict client's nulls for unset properties",
      ),
    });

    expect(result.isError).toBeFalsy();
    expect(configureTemplateFieldsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            label: "Company",
            inputType: "text",
            required: true,
          },
        ],
      }),
    );
  });

  test("create_template accepts a strict client's null for the document source it did not use", async () => {
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ id: "tmpl_new", name: "NDA", fieldCount: 3 });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "NDA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        name: "NDA",
        docx_base64: await makeValidDocxBase64(),
        file: null,
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "create_template",
        "sends a strict client's null for the unused file source",
      ),
    });

    expect(result.isError).toBeFalsy();
    expect(parseToolPayload(result)).toMatchObject({
      templateId: "tmpl_new",
      fieldCount: 3,
      name: "NDA",
    });
    expect(safeOutboundFetchBytesMock).not.toHaveBeenCalled();
  });

  test("configure_template_fields reports a config whose path is unknown without failing the call", async () => {
    // The service applies what it can and hands back the rest, so a bad path
    // costs its own entry, not the whole call.
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({
        issues: [
          {
            path: "fields.1",
            index: 1,
            message: "No marker {{ghost}} in the DOCX.",
            hint: "Configure only the paths the template reported.",
          },
        ],
        manifest: { version: 1, fields: [] },
      });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [{ path: "company" }, { path: "ghost", label: "Ghost" }],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBeFalsy();
    expect(parseToolPayload(result)).toMatchObject({
      name: "Company POA",
      issues: [
        {
          path: "fields.1",
          index: 1,
          message: "No marker {{ghost}} in the DOCX.",
        },
      ],
    });
  });

  test("configure_template_fields keeps the property a group entry could not carry", async () => {
    // A group's entry is applied; one property of it is not. The issue path
    // says which, and the entry number is the caller's own, so an entry the
    // schema dropped earlier cannot shift it.
    configureTemplateFieldsMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({
        issues: [
          {
            path: "fields.0.label",
            index: 0,
            property: "label",
            message:
              '"property_address" is a group of {{property_address.street}}; ' +
              "a group carries no label.",
            hint: "Send label on the child paths instead.",
          },
        ],
        manifest: { version: 1, fields: [] },
      });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Mietvertrag" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          { path: "property_address", label: "Anschrift", parts: [] },
          { path: "rent" },
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "configure_template_fields",
        "sends parts, a property the schema drops",
      ),
    });

    expect(parseToolPayload(result)).toMatchObject({
      issues: [
        { path: "fields.0.parts", index: 0 },
        { path: "fields.0.label", index: 0 },
      ],
    });
  });

  test("configure_template_fields passes a lookup format key's own entry to the service", async () => {
    // `{{company.address}}` is the "address" format of the lookup on
    // `company`. The entry is not the tool's to refuse: it reaches the
    // service, which folds it into that format and reports what a format
    // cannot hold, one property at a time.
    let received: unknown;
    configureTemplateFieldsMock.mockImplementation(async function* (options: {
      fields: unknown;
    }) {
      yield* [];
      received = options.fields;
      return Result.ok({
        issues: [
          {
            path: "fields.1.date_format",
            index: 1,
            property: "date_format",
            message:
              '"company.address" renders the "address" format of ' +
              '"company"\'s lookup; a format carries no date_format, so it ' +
              "was dropped.",
            hint: 'Send date_format on "company", the field a person fills.',
          },
        ],
        manifest: { version: 1, fields: [] },
      });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            source: {
              type: "lookup",
              registry: "krs",
              formats: [{ key: "address", template: "[seat]" }],
            },
          },
          {
            path: "company.address",
            label: "Registered address",
            required: true,
            date_format: { locale: "pl-PL", style: "long" },
            source: {
              type: "lookup",
              registry: "krs",
              formats: [{ key: "address", template: "[street], [city]" }],
            },
          },
        ],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBeFalsy();
    expect(received).toMatchObject([
      { path: "company" },
      {
        path: "company.address",
        required: true,
        lookup: {
          registry: "krs",
          formats: [{ key: "address", template: "[street], [city]" }],
        },
      },
    ]);
    expect(parseToolPayload(result)).toMatchObject({
      issues: [{ path: "fields.1.date_format", index: 1 }],
    });
  });

  /**
   * The exact call one model sent when it filled every optional property it
   * could see: a placeholder in every string, a `parts` entry with an empty
   * key, a lookup on a field that also declares a contact binding. The whole
   * call used to be refused, then the placeholder-filled entries were. Every
   * entry that can be applied must be, and each dropped key must be named.
   */
  test("configure_template_fields applies the usable entries of a placeholder-filled call", async () => {
    let received: unknown;
    configureTemplateFieldsMock.mockImplementation(async function* (options: {
      fields: unknown;
    }) {
      yield* [];
      received = options.fields;
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Dohoda o mlcenlivosti" }),
    );

    const placeholderEntry = (path: string) => ({
      path,
      label: path,
      hint: "",
      input_type: "text",
      options: [],
      validation: { required: true, min_length: 1, pattern: "" },
      required: true,
      parts: [{ key: "", label: "", input_type: "text", options: [] }],
      format: "",
      options_from: "",
      source: { type: "contact", field: "organizationName" },
      date_format: { locale: "cs", style: "long" },
    });

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          placeholderEntry("strana_a"),
          { path: "ucinnost_od", input_type: "date" },
          placeholderEntry("strana_b"),
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "configure_template_fields",
        "sends a model's placeholder-filled entries with retired keys",
      ),
    });

    expect(result.isError).toBeFalsy();
    // Every entry is configured, the placeholders it filled included...
    expect(received).toMatchObject([
      { path: "strana_a", label: "strana_a", inputType: "text" },
      { path: "ucinnost_od", inputType: "date" },
      { path: "strana_b", label: "strana_b", inputType: "text" },
    ]);
    // ...and the retired keys cost themselves, named at their own positions.
    const { issues } = asTestRaw<{ issues: { path: string }[] }>(
      parseToolPayload(result),
    );
    expect(issues.map((issue) => issue.path).toSorted()).toEqual([
      "fields.0.format",
      "fields.0.parts",
      "fields.2.format",
      "fields.2.parts",
    ]);
  });

  test("configure_template_fields applies an entry whose optional properties are empty placeholders", async () => {
    // The payload a model that fills every declared property actually sends,
    // taken verbatim from an authoring-eval trace: `options_from`, `format`
    // and the numeric bounds are placeholders it never meant to set.
    let received: unknown;
    configureTemplateFieldsMock.mockImplementation(async function* (options: {
      fields: unknown;
    }) {
      yield* [];
      received = options.fields;
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Dohoda o mlcenlivosti" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "rozhodne_pravo",
            label: "Rozhodné právo",
            hint: "Vyberte rozhodné právo.",
            input_type: "select",
            options: ["České republiky", "Slovenské republiky"],
            validation: {
              required: true,
              min_length: 0,
              max_length: 0,
              min: 0,
              max: 0,
              pattern: "",
              min_items: 0,
              max_items: 0,
            },
            required: true,
            options_from: "",
            source: { type: "person" },
            date_format: { locale: "cs", style: "long" },
          },
        ],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBeFalsy();
    const { issues } = asTestRaw<{ issues: { path: string }[] }>(
      parseToolPayload(result),
    );
    // `options_from: ""` is a placeholder the property refuses, so it reads as
    // omitted. A maximum of 0 admits nothing, so each of the two is refused
    // and named on its own; everything else the entry decided is applied.
    expect(received).toMatchObject([
      {
        path: "rozhodne_pravo",
        inputType: "select",
        options: ["České republiky", "Slovenské republiky"],
        required: true,
      },
    ]);
    expect(issues).toMatchObject([
      { path: "fields.0.validation.max_length" },
      { path: "fields.0.validation.max_items" },
    ]);
    expect(received).not.toMatchObject([{ optionsFrom: "" }]);
  });

  test("configure_template_fields drops one unusable optional property and keeps the entry", async () => {
    let received: unknown;
    configureTemplateFieldsMock.mockImplementation(async function* (options: {
      fields: unknown;
    }) {
      yield* [];
      received = options.fields;
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          { path: "company", label: "Company", options_from: "not a path!" },
        ],
      },
      context: createContext(),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBeFalsy();
    const { issues } = asTestRaw<{
      issues: { path: string; index: number; message: string }[];
    }>(parseToolPayload(result));
    expect(issues).toMatchObject([{ path: "fields.0.options_from", index: 0 }]);
    expect(issues[0]?.message).toContain("`options_from` was dropped");
    // The rest of the entry is applied.
    expect(received).toEqual([{ path: "company", label: "Company" }]);
  });

  test("configure_template_fields normalizes valid date formats and repairs invalid ones", async () => {
    let received: unknown;
    configureTemplateFieldsMock.mockImplementation(async function* (options: {
      fields: unknown;
    }) {
      yield* [];
      received = options.fields;
      return Result.ok({ issues: [], manifest: { version: 1, fields: [] } });
    });
    describeStoredTemplateMock.mockResolvedValue(
      describedTemplate({ name: "Company POA" }),
    );

    const result = await handleMcpToolCall({
      args: {
        template_id: TEMPLATE_ID,
        fields: [
          {
            path: "company",
            label: "Company",
            date_format: "not a date format",
          },
          { path: "signed_on", date_format: "en-GB-short" },
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "configure_template_fields",
        "sends date formats as strings the schema refuses",
      ),
    });

    expect(result.isError).toBeFalsy();
    const { issues } = asTestRaw<{
      issues: { path: string; index: number; message: string }[];
    }>(parseToolPayload(result));
    expect(issues).toMatchObject([{ path: "fields.0.date_format", index: 0 }]);
    expect(received).toEqual([
      { path: "company", label: "Company" },
      {
        path: "signed_on",
        dateFormat: { locale: "en-GB", style: "short" },
      },
    ]);
  });

  test("configure_template_fields forbids members without template:update permission", async () => {
    const result = await handleMcpToolCall({
      args: { template_id: TEMPLATE_ID, fields: [{ path: "company" }] },
      context: createContext({ memberRole: "intern" }),
      toolName: "configure_template_fields",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual(roleDenied("configure_template_fields"));
    expect(configureTemplateFieldsMock).not.toHaveBeenCalled();
  });

  test.each([
    { ids: [TEMPLATE_ID], detail: "full" },
    { template_id: TEMPLATE_ID },
  ])("list_templates refuses a cursor on a full read: %j", async (read) => {
    const result = await handleMcpToolCall({
      // Base64 of readable text: a cursor this surface could have issued, so
      // the contradiction with the full read is what the call is refused for.
      args: { ...read, cursor: "YWJj" },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "list_templates",
        "one row checks the retired template_id alias",
      ),
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "cursor",
        reason: "conflict",
        message: 'cursor continues a listing; detail "full" reads one record',
      },
    ]);
    expect(describeStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template rejects a request with no document source", async () => {
    const result = await handleMcpToolCall({
      args: { name: "NDA" },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBe(true);
    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["message"]).toContain(
      "Provide a document source: file, or docx_base64",
    );
    expect(createStoredTemplateMock).not.toHaveBeenCalled();
  });

  test("create_template prefers the attached file when inline bytes are also sent", async () => {
    // A host fills `file` from its own transport; `docx_base64` is typed by
    // the caller. When both arrive the transported bytes are the trustworthy
    // ones, so the call succeeds on the file and says what it ignored.
    const fileDocx = Buffer.from(await makeValidDocxBytes());
    safeOutboundFetchBytesMock.mockResolvedValue(hostFileResponse(fileDocx));
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ id: "tmpl_new", name: "NDA", fieldCount: 1 });
    });
    describeStoredTemplateMock.mockResolvedValue(describedTemplate());

    const result = await handleMcpToolCall({
      args: {
        name: "NDA",
        // Not a DOCX at all: if these bytes were decoded the call would fail
        // structural validation, so passing proves they never were.
        docx_base64: Buffer.from("not a docx").toBase64(),
        file: HOST_FILE_REFERENCE,
      },
      context: createOutboundContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBeFalsy();
    expect(safeOutboundFetchBytesMock).toHaveBeenCalled();
    // The attached file's bytes are the ones that reached the create path.
    const created = createStoredTemplateMock.mock.calls.at(0)?.at(0);
    expect(
      Buffer.from(
        asTestRaw<{ file: { bytes: ArrayBuffer } }>(created).file.bytes,
      ).equals(fileDocx),
    ).toBe(true);
    expect(parseToolPayload(result)).toMatchObject({
      templateId: "tmpl_new",
      warnings: [
        {
          code: "inline_bytes_ignored",
          message: expect.stringContaining("attached file was stored"),
        },
      ],
    });
  });

  test("create_template reports nothing extra when only one document source is sent", async () => {
    createStoredTemplateMock.mockImplementation(async function* () {
      yield* [];
      return Result.ok({ id: "tmpl_new", name: "NDA", fieldCount: 1 });
    });
    describeStoredTemplateMock.mockResolvedValue(describedTemplate());

    const result = await handleMcpToolCall({
      args: { name: "NDA", docx_base64: await makeValidDocxBase64() },
      context: createContext(),
      toolName: "create_template",
    });

    expect(result.isError).toBeFalsy();
    expect(parseToolPayload(result)).toMatchObject({ warnings: [] });
  });

  test("create_template advertises file as a host file parameter", async () => {
    const createTemplate = (await listMcpTools(createContext())).find(
      ({ name }) => name === "create_template",
    );

    expect(createTemplate?._meta).toMatchObject({
      "openai/fileParams": ["file"],
    });
    expect(createTemplate?.inputSchema).toMatchObject({
      properties: {
        file: {
          required: ["download_url", "file_id"],
          properties: {
            download_url: { type: "string" },
            file_id: { type: "string" },
            mime_type: { type: "string" },
            file_name: { type: "string" },
          },
        },
      },
    });
    // Nothing is required at the schema level: creating needs a name and a
    // document, publishing over an existing template needs its id and either,
    // and the partial checks decide which combination the call is.
    expect(createTemplate?.inputSchema.required).toEqual([]);
  });
});
