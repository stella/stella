import { panic } from "better-result";

import type {
  EntityPriority,
  TaskStatus,
} from "@stll/api-contract/entity-options";
import type { ContactType } from "@stll/api-contract/workspace-contacts";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { withActiveUpload } from "@/lib/files/active-uploads";
import { deriveIdempotentRequest } from "@/lib/idempotency/idempotent-subrequest";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import {
  finalizeFileEntity,
  prepareSingleFileEntityUpload,
  putFileEntity,
} from "@/lib/workspaces/mutations/use-create-file-entities";
import { createTimeEntry } from "@/lib/workspaces/time-entries-api";

type ManualLine = {
  description: string;
  amountMinor: number;
  vatRateBps: number;
  vatTreatment:
    | "domestic_vat"
    | "not_vat_payer"
    | "outside_scope"
    | "reverse_charge"
    | "exempt";
  exemptionReason?: string | undefined;
};

type InvoiceRecord = {
  kind: "invoice";
  workspaceId: string;
  invoiceDate: string;
  dueDate?: string | undefined;
  currency: string;
  invoiceNumber?: string | undefined;
  reference?: string | undefined;
  notes?: string | undefined;
  timeEntryIds: readonly string[];
  expectedTotalAmount?: number | undefined;
  line?: ManualLine | undefined;
};

type DocumentRecord = {
  kind: "document";
  workspaceId: string;
  file: File;
  documentsLabel: string;
};

export type LinkedRecord =
  | {
      kind: "contact";
      workspaceId: string;
      type: ContactType;
      displayName: string;
      email?: string | undefined;
      phone?: string | undefined;
      notes?: string | undefined;
    }
  | {
      kind: "task";
      workspaceId: string;
      name: string;
      dueDate?: string | undefined;
      priority?: EntityPriority | undefined;
      status?: TaskStatus | undefined;
    }
  | {
      kind: "time";
      workspaceId: string;
      dateWorked: string;
      timezoneId: string;
      durationMinutes: number;
      narrative: string;
      billable?: boolean | undefined;
    }
  | InvoiceRecord
  | DocumentRecord;

export type UploadCheckpoint = {
  uploadId?: string | undefined;
  onReserved: (uploadId: string) => void;
};

const createDraft = async (
  record: InvoiceRecord,
  request: IdempotentRequest,
) => {
  const invoices = api.invoices({
    workspaceId: toSafeId<"workspace">(record.workspaceId),
  });
  const {
    line,
    invoiceDate,
    dueDate,
    currency,
    invoiceNumber,
    reference,
    notes,
    timeEntryIds,
    expectedTotalAmount,
  } = record;
  const draft = unwrapApiResponse(
    await invokeCapability("invoices.create", async (capability) =>
      invoices.put(
        {
          invoiceDate,
          currency,
          ...(invoiceNumber !== undefined && { invoiceNumber }),
          ...(reference !== undefined && { reference }),
          ...(notes !== undefined && { notes }),
          ...(dueDate !== undefined && { dueDate }),
          ...(expectedTotalAmount !== undefined && { expectedTotalAmount }),
          timeEntryIds: timeEntryIds.map((id) => toSafeId<"timeEntry">(id)),
        },
        {
          ...capability,
          headers: {
            "Idempotency-Key": request.headers["Idempotency-Key"],
            ...capability.headers,
          },
        },
      ),
    ),
  );
  if (line) {
    // A failed line leaves a draft. Replaying both steps recovers that draft
    // and lets the server replay a line whose response was lost.
    const replay = await deriveIdempotentRequest(request, "manual-line");
    unwrapApiResponse(
      await invokeCapability("invoices.lines.create", async (capability) =>
        invoices({ invoiceId: draft.id }).lines.post(
          {
            source: {
              type: "manual",
              description: line.description,
              quantity: "1",
              unitPriceMinor: line.amountMinor,
            },
            vatRateBps: line.vatRateBps,
            vatTreatment: line.vatTreatment,
            ...(line.exemptionReason !== undefined && {
              exemptionReason: line.exemptionReason,
            }),
          },
          {
            ...capability,
            headers: {
              "Idempotency-Key": replay.headers["Idempotency-Key"],
              ...capability.headers,
            },
          },
        ),
      ),
    );
  }
  return draft.id;
};

const uploadDocument = async (
  { file, workspaceId, documentsLabel }: DocumentRecord,
  request: IdempotentRequest,
  checkpoint: UploadCheckpoint,
) =>
  withActiveUpload(async () => {
    const signal = new AbortController().signal;
    let uploadId = checkpoint.uploadId;
    if (uploadId === undefined) {
      const properties = api.properties({
        workspaceId: toSafeId<"workspace">(workspaceId),
      });
      const existing = unwrapApiResponse(await properties.get()).find(
        (property) => property.content.type === "file",
      );
      const propertyId =
        existing?.id ??
        unwrapApiResponse(
          await properties.put(
            { name: documentsLabel, contentType: "file" },
            await deriveIdempotentRequest(request, "file-column"),
          ),
        ).id;
      const grant = await prepareSingleFileEntityUpload({
        file,
        workspaceId,
        propertyId,
        signal,
      });
      await putFileEntity({ file, workspaceId, grant, signal });
      uploadId = grant.uploadId;
      // Finalize may commit before its response arrives. Store the identity
      // before sending it so resuming can only finalize the same upload.
      checkpoint.onReserved(uploadId);
    }
    const created = await finalizeFileEntity({ workspaceId, uploadId, signal });
    return created.entityId;
  });

export const writeLinkedRecord = async (
  record: LinkedRecord,
  idempotencyKey: string,
  checkpoint?: UploadCheckpoint,
): Promise<string> => {
  const request = { headers: { "Idempotency-Key": idempotencyKey } };
  switch (record.kind) {
    case "contact": {
      const { type, displayName, email, phone, notes, workspaceId } = record;
      const contact = unwrapApiResponse(
        await api.contacts.put(
          {
            type,
            displayName,
            ...(type === "organization" && { organizationName: displayName }),
            ...(email && {
              emails: [
                { type: "other" as const, address: email, isPrimary: true },
              ],
            }),
            ...(phone && {
              phones: [
                { type: "other" as const, number: phone, isPrimary: true },
              ],
            }),
            ...(notes && { notes }),
          },
          request,
        ),
      );
      unwrapApiResponse(
        await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .contacts.put(
            { contactId: toSafeId<"contact">(contact.id), role: "other" },
            await deriveIdempotentRequest(request, "matter-contact"),
          ),
      );
      return contact.id;
    }
    case "task": {
      const { name, dueDate, status, priority, workspaceId } = record;
      const created = unwrapApiResponse(
        await api
          .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .put(
            {
              name,
              ...(dueDate !== undefined && { dueDate }),
              ...(status !== undefined && { status }),
              ...(priority !== undefined && { priority }),
            },
            request,
          ),
      );
      return created.entityId;
    }
    case "time": {
      const {
        workspaceId,
        dateWorked,
        timezoneId,
        durationMinutes,
        narrative,
        billable,
      } = record;
      const entry = await createTimeEntry(
        workspaceId,
        {
          dateWorked,
          timezoneId,
          durationMinutes,
          narrative,
          ...(billable !== undefined && { billable }),
        },
        request,
      );
      return entry.id;
    }
    case "invoice":
      return await createDraft(record, request);
    case "document":
      if (checkpoint === undefined) {
        return panic("Document import requires a durable upload checkpoint");
      }
      return await uploadDocument(record, request, checkpoint);
  }
};
