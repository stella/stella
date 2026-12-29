import { panic, Result } from "better-result";
import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";

import { scopePreflightFailure } from "../../../../packages/cli/src/auth/command-scopes";
import { RESOURCE_SCOPE_PREFIX } from "../../../../packages/cli/src/auth/scopes";
import type { BatchResponse } from "../../../../packages/cli/src/batch/runner";
import { bindCapabilityCatalog } from "../../../../packages/cli/src/capability-catalog-session";
import { batchToolResponse } from "../../../../packages/cli/src/commands/batch";
import {
  STELLA_API_KEY,
  STELLA_SERVER_URL,
} from "../../../../packages/cli/src/env";
import {
  buildUploadFinalizeInput,
  DOCUMENT_VERSION_UPLOAD_TRANSPORT,
} from "../../../../packages/cli/src/generated/document-version-upload-transport";
import {
  MCP_CAPABILITY_CATALOG,
  MCP_CAPABILITY_EXECUTORS,
} from "../../../../packages/cli/src/generated/mcp-contract";
import {
  type LiveCapabilityCatalog,
  parseLiveCapabilityCatalog,
} from "../../../../packages/cli/src/live-capability-catalog";
import {
  fetchMachineIdentity,
  fetchToolsListRaw,
  readResource,
  withBatchToolClient,
} from "../../../../packages/cli/src/mcp-client";
import { validateFetchedToolsList } from "../../../../packages/cli/src/registry-trust";
import {
  completePresignedUpload,
  putPresignedObject,
} from "../../../../packages/cli/src/upload-document";
import type { SourceItem } from "../../src/features/matter-import/migration-package";
import { digest, type FailureKind, MigrationError } from "./queue";

const refuse: (message: string, kind?: FailureKind) => never = (
  message,
  kind,
) => {
  throw new MigrationError({ message, ...(kind && { kind }) });
};

const credentials = () => {
  const serverUrl = STELLA_SERVER_URL?.trim().replace(/\/$/u, "");
  const token = STELLA_API_KEY?.trim();
  if (!serverUrl || !token) {
    return refuse(
      "Set STELLA_SERVER_URL and STELLA_API_KEY before starting a migration.",
    );
  }
  return { serverUrl, token };
};

let catalog: LiveCapabilityCatalog | undefined;
let grantedScopes: readonly string[] = [];

const loadCatalog = async (): Promise<LiveCapabilityCatalog> => {
  const options = credentials();
  const listed = await fetchToolsListRaw(options);
  if (Result.isError(listed)) {
    return refuse("Unable to read the server's tools.");
  }
  const trusted = validateFetchedToolsList(listed.value.rawBody);
  if (!trusted.ok || !trusted.capabilityCatalogDigest) {
    return refuse("Server did not advertise a valid capability catalog.");
  }
  const uri = MCP_CAPABILITY_CATALOG.resourceUri;
  const resource = await readResource({ ...options, uri });
  if (Result.isError(resource)) {
    return refuse("Unable to read the capability catalog.");
  }
  const text = resource.value.contents.find(
    (content) => content.uri === uri,
  )?.text;
  if (!text) {
    return refuse("Missing capability catalog.");
  }
  const parsed = parseLiveCapabilityCatalog(text, { full: true });
  if (
    Result.isError(parsed) ||
    parsed.value.digest !== trusted.capabilityCatalogDigest
  ) {
    return refuse("The advertised capability catalog changed or was invalid.");
  }
  catalog = parsed.value;
  bindCapabilityCatalog({
    status: "bound",
    digest: catalog.digest,
    discard: async () => {
      catalog = undefined;
      await loadCatalog();
    },
  });
  return catalog;
};

export const getIdentity = async () => {
  const identity = await fetchMachineIdentity(credentials());
  if (Result.isError(identity) || !identity.value.organizationId) {
    return refuse("Unable to verify the migration organization.");
  }
  grantedScopes = identity.value.scopes;
  await loadCatalog();
  return identity.value;
};

const upload = DOCUMENT_VERSION_UPLOAD_TRANSPORT.capability;
const requirements = (item: SourceItem) => {
  switch (item.kind) {
    case "contact":
      return [
        "contacts.create",
        "matters.contacts.list",
        "matters.contacts.create",
      ];
    case "task":
      return ["tasks.create"];
    case "time":
      return ["time-entries.create"];
    case "invoice":
      return [
        "invoices.create",
        "invoices.prefill",
        "invoices.get",
        "invoices.lines.create",
      ];
    case "document":
      return [
        "properties.list",
        "properties.create",
        upload.reserve,
        upload.finalize,
      ];
    default:
      item satisfies never;
      return panic("Unknown migration record");
  }
};

// The live catalog names fully qualified scopes. CLI preflight accepts
// command names and applies the resource prefix and scope implications.
const commandScope = (scope: string) =>
  scope.startsWith(RESOURCE_SCOPE_PREFIX)
    ? scope.slice(RESOURCE_SCOPE_PREFIX.length)
    : scope;

export const validateCapabilities = async (
  items: readonly SourceItem[],
): Promise<void> => {
  const current = catalog ?? (await loadCatalog());
  const required = new Set([
    "matters.list",
    "contacts.list",
    "matters.create",
    ...items.flatMap(requirements),
  ]);
  for (const id of required) {
    const entry = current.entries.find((candidate) => candidate.id === id);
    if (
      !entry ||
      entry.transport.type !== "json" ||
      entry.destructive ||
      entry.confirmation === "required"
    ) {
      refuse(`Unavailable migration capability: ${id}`);
    }
    if (
      scopePreflightFailure({
        scope: commandScope(entry.scope),
        additionalScopes: entry.additionalScopes?.map(commandScope),
        effectiveGrants: { type: "known", scopes: grantedScopes },
      })
    ) {
      refuse(`Missing access for: ${id}`, "account");
    }
    // Upload reservations only stage bytes. Finalize replays by upload ID.
    if (
      entry.access === "write" &&
      id !== upload.reserve &&
      id !== upload.finalize &&
      entry.idempotency?.type !== "replay"
    ) {
      refuse(`Missing replay support: ${id}`);
    }
  }
};

type Input = Record<string, unknown>;
type Execute = (
  capability: string,
  input: Input,
  key?: string,
) => Promise<unknown>;

const MAX_RATE_RETRIES = 5;
const MAX_WAIT_MS = 120_000;
const SECOND_MS = 1000;

// Retry only explicit refusals. An interrupted write may have committed.
export const runAdmitted = async (
  operation: () => Promise<BatchResponse>,
  wait: (ms: number) => Promise<void> = async (ms) => {
    await delay(ms);
  },
) => {
  for (let attempt = 0; attempt <= MAX_RATE_RETRIES; attempt++) {
    const response = await operation();
    if (
      response.status !== "retry_later" ||
      response.code !== "rate_limited" ||
      attempt === MAX_RATE_RETRIES
    ) {
      return response;
    }
    const seconds = Number(response.retryAfter);
    const ms =
      Number.isFinite(seconds) && seconds >= 0
        ? Math.ceil(seconds * SECOND_MS)
        : Date.parse(response.retryAfter ?? "") - Date.now();
    const backoff = Number.isFinite(ms)
      ? Math.max(ms, 0)
      : SECOND_MS * 2 ** attempt;
    if (backoff > MAX_WAIT_MS) {
      return response;
    }
    await wait(backoff);
  }
  return refuse("Rate limit wait budget exhausted.");
};

const failedUpload = v.object({
  message: v.string(),
  code: v.string(),
  issues: v.optional(v.array(v.object({ code: v.optional(v.string()) }))),
});

export const unpackResponse = (
  response: BatchResponse,
  capability: string,
): unknown => {
  if (response.status === "ok" && response.result !== undefined) {
    return response.result;
  }
  if (capability === upload.finalize && response.status === "error") {
    const details = v.safeParse(failedUpload, response.error);
    if (
      details.success &&
      (details.output.code === "upload_not_found" ||
        details.output.issues?.some(
          (issue) => issue.code === "upload_not_found",
        ) ||
        [
          "Upload finalize deadline passed",
          "Upload not found in staging",
          "tmp-missing",
        ].includes(details.output.message))
    ) {
      return { stageUnavailable: true };
    }
  }
  return refuse(`Capability failed: ${capability}`);
};

const execute: Execute = async (capability, input, key) => {
  const writing = key !== undefined || capability === "matters.archive";
  const name = !writing
    ? MCP_CAPABILITY_EXECUTORS.read
    : MCP_CAPABILITY_EXECUTORS.write;
  const access = writing ? "write" : "read";
  const request = {
    name,
    args: { capability, input },
    ...(key !== undefined &&
      capability !== upload.reserve &&
      capability !== upload.finalize && { idempotencyKey: key }),
  };
  const response = await withBatchToolClient({
    ...credentials(),
    operation: async (call) =>
      await runAdmitted(async () =>
        batchToolResponse(await call(request), access),
      ),
  });
  if (Result.isError(response)) {
    return refuse(`Capability unavailable: ${capability}`);
  }
  return unpackResponse(response.value, capability);
};

export const readCapability = async (
  capability: string,
  input: Input,
): Promise<unknown> => await execute(capability, input);

const identifier = v.pipe(v.string(), v.nonEmpty());
const created = v.object({ id: identifier });
const createdEntity = v.object({ entityId: identifier });
const contactLinks = v.object({
  contacts: v.array(v.object({ contact: v.nullable(created) })),
  overflow: v.boolean(),
});
const fileColumns = v.array(
  v.object({ id: identifier, content: v.object({ type: v.string() }) }),
);
const finalized = v.object({
  finalizedResult: v.object({
    type: v.literal("entity_create"),
    entityId: identifier,
  }),
});
const draft = v.object({
  lines: v.array(
    v.object({
      description: v.string(),
      quantity: v.string(),
      unitPrice: v.number(),
      vatRateBps: v.number(),
      vatTreatment: v.string(),
      exemptionReason: v.nullish(v.string()),
    }),
  ),
});
type LinkedInput = {
  item: SourceItem;
  workspaceId: string;
  file: File | undefined;
  key: string;
  partialId: string | undefined;
  checkpoint: (id: string) => void;
};

const stageDocument = async (
  { workspaceId, file, key }: LinkedInput,
  call: Execute,
) => {
  if (!file) {
    return refuse("Missing document.");
  }
  const params = { matterId: workspaceId };
  const columns = v.parse(
    fileColumns,
    await call("properties.list", { params }),
  );
  const propertyId =
    columns.find((column) => column.content.type === "file")?.id ??
    v.parse(
      created,
      await call(
        "properties.create",
        { params, body: { name: "Documents", contentType: "file" } },
        digest(`${key}:file-column`),
      ),
    ).id;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const payload = await call(
    upload.reserve,
    {
      params,
      body: {
        purpose: "entity_create",
        propertyId,
        name: file.name,
        mimeType: file.type,
        size: file.size,
        sha256Hex: digest(bytes),
      },
    },
    key,
  );
  const staged = await completePresignedUpload({
    capability: upload.reserve,
    reserved: { status: "ok", payload },
    bytes,
    put: putPresignedObject,
  });
  if (Result.isError(staged)) {
    return refuse("Unable to stage the document.");
  }
  return staged.value.uploadId;
};

const stageUnavailable = v.object({ stageUnavailable: v.literal(true) });
const writeDocument = async (
  options: LinkedInput,
  call: Execute,
  stage: typeof stageDocument,
) => {
  const { workspaceId, key, partialId, checkpoint } = options;
  const finalize = async (uploadId: string) =>
    await call(
      upload.finalize,
      buildUploadFinalizeInput({ uploadId, workspaceId }),
      digest(`${key}:finalize:${uploadId}`),
    );
  if (partialId) {
    const resumed = await finalize(partialId);
    if (!v.is(stageUnavailable, resumed)) {
      return v.parse(finalized, resumed).finalizedResult.entityId;
    }
  }
  const uploadId = await stage(options, call);
  checkpoint(uploadId);
  return v.parse(finalized, await finalize(uploadId)).finalizedResult.entityId;
};

const writeInvoice = async (
  item: Extract<SourceItem, { kind: "invoice" }>,
  { workspaceId, key, partialId, checkpoint }: LinkedInput,
  call: Execute,
) => {
  const params = { matterId: workspaceId };
  const {
    invoiceDate,
    currency,
    invoiceNumber,
    reference,
    notes,
    dueDate,
    line,
  } = item;
  if (!line) {
    return refuse("A manual invoice line is required.");
  }
  if (!partialId) {
    const prefill = v.parse(
      v.object({ billingMode: v.string() }),
      await call("invoices.prefill", { params, query: {} }),
    );
    if (prefill.billingMode === "flat_fee") {
      return refuse("Cannot add a manual line to a flat-fee draft.");
    }
  }
  const invoiceId =
    partialId ??
    v.parse(
      created,
      await call(
        "invoices.create",
        {
          params,
          body: {
            invoiceDate,
            currency,
            invoiceNumber,
            reference,
            notes,
            dueDate,
            timeEntryIds: [],
          },
        },
        key,
      ),
    ).id;
  const invoiceParams = { ...params, invoiceId };
  if (partialId) {
    const { lines } = v.parse(
      draft,
      await call("invoices.get", { params: invoiceParams }),
    );
    if (lines.length) {
      const [first] = lines;
      if (
        lines.length === 1 &&
        first?.description === line.description &&
        first.unitPrice === line.amountMinor &&
        /^1(?:\.0+)?$/u.test(first.quantity) &&
        first.vatRateBps === line.vatRateBps &&
        first.vatTreatment === line.vatTreatment &&
        (first.exemptionReason ?? undefined) === line.exemptionReason
      ) {
        return invoiceId;
      }
      return refuse("The draft has changed. Check its lines before resuming.");
    }
  } else {
    checkpoint(invoiceId);
  }
  const {
    description,
    amountMinor,
    vatRateBps,
    vatTreatment,
    exemptionReason,
  } = line;
  v.parse(
    created,
    await call(
      "invoices.lines.create",
      {
        params: invoiceParams,
        body: {
          source: {
            type: "manual",
            description,
            quantity: "1",
            unitPriceMinor: amountMinor,
          },
          vatRateBps,
          vatTreatment,
          exemptionReason,
        },
      },
      digest(`${key}:manual-line`),
    ),
  );
  return invoiceId;
};

const writeContact = async (
  item: Extract<SourceItem, { kind: "contact" }>,
  { workspaceId, key, partialId, checkpoint }: LinkedInput,
  call: Execute,
) => {
  const { type, displayName, email, phone, notes } = item;
  const params = { matterId: workspaceId };
  const contactId =
    partialId ??
    v.parse(
      created,
      await call(
        "contacts.create",
        {
          body: {
            type,
            displayName,
            ...(type === "organization" && { organizationName: displayName }),
            ...(email && {
              emails: [{ address: email, type: "other", isPrimary: true }],
            }),
            ...(phone && {
              phones: [{ number: phone, type: "other", isPrimary: true }],
            }),
            ...(notes && { notes }),
          },
        },
        key,
      ),
    ).id;
  if (partialId) {
    const links = v.parse(
      contactLinks,
      await call("matters.contacts.list", { params }),
    );
    if (links.contacts.some((row) => row.contact?.id === contactId)) {
      return contactId;
    }
    if (links.overflow) {
      return refuse("Matter contact list is incomplete.");
    }
  } else {
    checkpoint(contactId);
  }
  await call(
    "matters.contacts.create",
    { params, body: { contactId, role: "other" } },
    digest(`${key}:matter-contact`),
  );
  return contactId;
};

export const migrationWriters = (call: Execute, stage = stageDocument) => ({
  createMatter: async (
    matter: { name: string; reference?: string; clientId?: string },
    key: string,
  ): Promise<string> =>
    v.parse(created, await call("matters.create", { body: matter }, key)).id,
  writeLinked: async (options: LinkedInput): Promise<string> => {
    const { item, workspaceId, key } = options;
    const params = { matterId: workspaceId };
    switch (item.kind) {
      case "contact":
        return await writeContact(item, options, call);
      case "invoice":
        return await writeInvoice(item, options, call);
      case "document":
        return await writeDocument(options, call, stage);
      case "time": {
        const { dateWorked, timezoneId, durationMinutes, narrative, billable } =
          item;
        const body = {
          dateWorked,
          timezoneId,
          durationMinutes,
          narrative,
          ...(billable !== undefined && { billable }),
        };
        return v.parse(
          created,
          await call("time-entries.create", { params, body }, key),
        ).id;
      }
      case "task": {
        const { name, dueDate, priority, status } = item;
        const body = {
          name,
          ...(dueDate && { dueDate }),
          ...(priority && { priority }),
          ...(status && { status }),
        };
        return v.parse(
          createdEntity,
          await call("tasks.create", { params, body }, key),
        ).entityId;
      }
      default:
        item satisfies never;
        return panic("Unknown migration record");
    }
  },
});

export const { createMatter, writeLinked } = migrationWriters(execute);

export const archiveMatter = async (matterId: string) => {
  const current = catalog ?? (await loadCatalog());
  const operation = current.entries.find(
    (entry) => entry.id === "matters.archive",
  );
  if (
    !operation ||
    operation.destructive ||
    operation.confirmation === "required" ||
    operation.access !== "write"
  ) {
    refuse("Archive unavailable");
  }
  const response = await execute("matters.archive", { params: { matterId } });
  v.parse(v.object({ success: v.literal(true) }), response);
};
