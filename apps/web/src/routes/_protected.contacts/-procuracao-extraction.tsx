import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { DOCUMENT_UPLOAD_PUT_TIMEOUT_MS } from "@stll/api-contract";
import { fetchWithTimeout } from "@stll/fetch";
import { sha256Hex } from "@stll/sha256/browser";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { AlertTriangleIcon, FileTextIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { isDocxFile } from "@/lib/consts";
import { contactsKeys } from "@/lib/contacts/queries";
import { toAPIError } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { withActiveUpload } from "@/lib/files/active-uploads";
import { validateUploadFileSize } from "@/lib/files/upload-file-validation";
import {
  CapabilityAction,
  useAIActionAvailability,
} from "@/lib/organization/feature-access/capability-actions";
import { customFieldId } from "@/routes/_protected.contacts/-import-candidate";
import type {
  ImportCandidate,
  ImportEditableField,
} from "@/routes/_protected.contacts/-import-candidate";
import {
  ImportCandidateCard,
  ImportResultsList,
  useImportReview,
} from "@/routes/_protected.contacts/-import-review";
import type { ImportReview } from "@/routes/_protected.contacts/-import-review";

/** A procuração states Brazilian tax ids, so the batch is checksum-checked. */
const PROCURACAO_TAX_ID_SCHEME = "br_cpf_cnpj" as const;

const EXTRACT_ACTION_KIND = "contacts.extract-power-of-attorney";

type ExtractResponse = Awaited<
  ReturnType<(typeof api.contacts)["extract-from-procuracao"]["post"]>
>;

type ExtractData = Exclude<
  NonNullable<Extract<ExtractResponse, { data: unknown }>["data"]>,
  Response
>;

type OutorganteCandidate = ExtractData["outorgantes"][number];

/**
 * The qualification a procuração states about a grantor has no first-class
 * contact field, so each label lands in `metadata.customFields` under its own
 * Brazilian-Portuguese name — the wording the source document itself uses.
 */
const PROCURACAO_CUSTOM_FIELDS = [
  { key: "rg", label: "RG" },
  { key: "nacionalidade", label: "Nacionalidade" },
  { key: "estadoCivil", label: "Estado civil" },
  { key: "profissao", label: "Profissão" },
  { key: "uniaoEstavel", label: "União estável" },
] as const satisfies readonly {
  key: keyof OutorganteCandidate;
  label: string;
}[];

/** What a reviewer may edit on an extracted grantor. */
const PROCURACAO_REVIEW_FIELDS = [
  "type",
  "display_name",
  "tax_id",
  "primary_email",
  "address_line_1",
] as const satisfies readonly ImportEditableField[];

const trimmedOrUndefined = (value: string | null): string | undefined =>
  value?.trim() || undefined;

const toImportCandidate = (
  outorgante: OutorganteCandidate,
): ImportCandidate => {
  const customFields = PROCURACAO_CUSTOM_FIELDS.flatMap(
    ({ key, label }, index) => {
      const value = trimmedOrUndefined(outorgante[key]);
      return value ? [{ id: customFieldId(label, index), label, value }] : [];
    },
  );
  const taxId = trimmedOrUndefined(outorgante.taxId);
  const email = trimmedOrUndefined(outorgante.email);
  const address = trimmedOrUndefined(outorgante.endereco);

  return {
    type: outorgante.contactType ?? "person",
    displayName: outorgante.nome?.trim() ?? "",
    ...(taxId && { taxId }),
    ...(email && {
      emails: [{ type: "work", address: email, isPrimary: true }],
    }),
    ...(address && {
      addresses: [{ type: "office", line1: address, isPrimary: true }],
    }),
    ...(customFields.length > 0 && { metadata: { customFields } }),
  };
};

/**
 * Where the procuração flow currently sits, as seen by the host dialog:
 * `idle` shows the drop zone (plus whatever else the host renders),
 * `review` shows editable outorgante rows, `done` shows the import receipt.
 */
type ProcuracaoExtractionStage = "idle" | "review" | "done";

export type ProcuracaoExtractionState = {
  stage: ProcuracaoExtractionStage;
  isExtracting: boolean;
  isConfirming: boolean;
  canConfirm: boolean;
  sourceTruncated: boolean;
  review: ImportReview;
  extractFile: (file: File) => Promise<void>;
  confirm: () => Promise<void>;
  reset: () => void;
};

/**
 * Upload a procuração, extract outorgante candidates, let the user edit them,
 * and commit them through the reviewed contact import. Presentation lives in
 * `ProcuracaoDropZone` and `ProcuracaoReview`; the host dialog decides where
 * to place them.
 */
export const useProcuracaoExtraction = (): ProcuracaoExtractionState => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const review = useImportReview({
    onImported: async () => {
      await queryClient.invalidateQueries({ queryKey: contactsKeys.all });
    },
  });

  const [isExtracting, setIsExtracting] = useState(false);
  const [sourceTruncated, setSourceTruncated] = useState(false);

  const reset = () => {
    setIsExtracting(false);
    setSourceTruncated(false);
    review.reset();
  };

  const extractFile = async (file: File) => {
    if (!isDocxFile(file)) {
      notifyUserProblem(
        "expected",
        t("contacts.extractProcuracao.invalidFileType"),
      );
      return;
    }
    const size = validateUploadFileSize(file.size);
    if (Result.isError(size)) {
      notifyUserProblem("expected", size.error.message);
      return;
    }

    setIsExtracting(true);
    const extraction = await Result.tryPromise({
      try: async () =>
        await withActiveUpload(async () => {
          const fileBuffer = await file.arrayBuffer();
          const presignResponse = await api.contacts["procuracao-upload"].post({
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            sha256Hex: await sha256Hex(fileBuffer),
          });

          if (presignResponse.error) {
            throw toAPIError(presignResponse.error);
          }

          const putResponse = await fetchWithTimeout(presignResponse.data.url, {
            method: "PUT",
            headers: presignResponse.data.headers,
            body: file,
            timeoutMs: DOCUMENT_UPLOAD_PUT_TIMEOUT_MS,
          });
          if (!putResponse.ok) {
            throw new ClientOperationError({
              action: "upload-procuracao-source",
              message: `Upload failed with status ${putResponse.status}`,
            });
          }

          const response = await api.contacts["extract-from-procuracao"].post({
            uploadId: presignResponse.data.uploadId,
          });

          if (response.error) {
            throw toAPIError(response.error);
          }

          return response.data;
        }),
      catch: (error) => error,
    });
    setIsExtracting(false);

    if (Result.isError(extraction)) {
      getAnalytics().captureError(extraction.error, {
        fingerprintKey: "useProcuracaoExtraction.extractFile:failure",
        scope: {
          type: "handler",
          handlerId: "useProcuracaoExtraction.extractFile:failure",
        },
      });
      notifyUserError(
        extraction.error,
        t("contacts.extractProcuracao.parseErrorGeneric"),
      );
      return;
    }

    const { outorgantes, truncated } = extraction.value;
    setSourceTruncated(truncated);
    if (outorgantes.length === 0) {
      stellaToast.add({
        title: t("contacts.extractProcuracao.noOutorganteFound"),
        type: "info",
      });
      return;
    }

    await review.seedValidated({
      candidates: outorgantes.map(toImportCandidate),
      taxIdScheme: PROCURACAO_TAX_ID_SCHEME,
    });
  };

  return {
    stage: resolveStage(review),
    isExtracting: isExtracting || review.isSeeding,
    isConfirming: review.isImporting,
    canConfirm: review.canImport,
    sourceTruncated,
    review,
    extractFile,
    confirm: review.commit,
    reset,
  };
};

const resolveStage = (review: ImportReview): ProcuracaoExtractionStage => {
  if (review.results) {
    return "done";
  }
  if (review.rows.length > 0) {
    return "review";
  }
  return "idle";
};

type ProcuracaoDropZoneProps = {
  isExtracting: boolean;
  onFile: (file: File) => void;
};

/**
 * Visible drop target for a procuração `.docx`: drag a file onto it, or click
 * (Enter/Space) to open the file picker. The host owns what happens with the
 * file; this only guards for a single file and hands it over.
 */
export const ProcuracaoDropZone = ({
  isExtracting,
  onFile,
}: ProcuracaoDropZoneProps) => {
  const t = useTranslations();
  const availability = useAIActionAvailability(EXTRACT_ACTION_KIND, {
    enabled: true,
  });
  const { ref, isDropTarget } = useExternalFileDrop({
    exceptionScope: {
      type: "handler",
      handlerId: "ProcuracaoDropZone.useExternalFileDrop",
    },
    onDrop: (files) => {
      const file = files.at(0);
      if (file) {
        onFile(file);
      }
    },
    enabled: !isExtracting && availability === "available",
  });

  const openPicker = () => {
    if (!isExtracting) {
      openFilePicker({ accept: ".docx", onPick: ([file]) => onFile(file) });
    }
  };

  return (
    <div className="empty:hidden" ref={ref}>
      <CapabilityAction
        action={{ capability: "ai", actionKind: EXTRACT_ACTION_KIND }}
        surface="control"
      >
        {(unavailable) => (
          // Not `disabled` while extracting: the zone keeps its colour behind
          // the loader (a disabled Button dims) and shows a busy cursor;
          // `openPicker` already ignores the click.
          <Button
            aria-busy={isExtracting}
            aria-disabled={isExtracting || undefined}
            tabIndex={isExtracting ? -1 : undefined}
            className="w-full items-stretch"
            onClick={openPicker}
            variant="plain"
            {...unavailable}
          >
            {/* The drop surface, lit while a file is dragged over it. */}
            <span
              className={cn(
                "bg-muted-subtle hover:bg-muted flex w-full flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-5 text-center",
                isDropTarget && "border-primary bg-primary/5",
                isExtracting && "cursor-progress",
              )}
            >
              {isExtracting ? (
                <Loader className="size-5" size="sm" variant="decorative" />
              ) : (
                <FileTextIcon className="text-muted-foreground size-5" />
              )}
              <span className="text-sm font-medium">
                {t(
                  isExtracting
                    ? "contacts.extractProcuracao.extracting"
                    : "contacts.extractProcuracao.dropZone",
                )}
              </span>
              <span className="text-muted-foreground text-xs">
                {t("contacts.extractProcuracao.fileHint")}
              </span>
            </span>
          </Button>
        )}
      </CapabilityAction>
    </div>
  );
};

type ProcuracaoReviewProps = {
  extraction: Pick<ProcuracaoExtractionState, "review" | "sourceTruncated">;
};

/** Editable outorgante rows before confirmation, or the receipt after it. */
export const ProcuracaoReview = ({ extraction }: ProcuracaoReviewProps) => {
  const t = useTranslations();
  const { review, sourceTruncated } = extraction;

  if (review.results) {
    return <ImportResultsList results={review.results} />;
  }

  return (
    <>
      {sourceTruncated && (
        <p className="bg-warning/10 text-warning-foreground flex items-start gap-2 rounded-md p-3 text-xs">
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
          {t("contacts.extractProcuracao.sourceTruncated")}
        </p>
      )}
      {review.validation.status === "failed" && (
        <p className="text-destructive flex items-start gap-2 text-xs">
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
          {review.validation.message}
        </p>
      )}
      <p className="text-muted-foreground text-xs">
        {t("contacts.import.previewSummary", {
          invalid: review.errorCount,
          valid: review.validCount,
        })}
      </p>
      {review.rows.map((row) => (
        <ImportCandidateCard
          fields={PROCURACAO_REVIEW_FIELDS}
          key={row.id}
          onChange={(candidate) => review.updateRow(row.id, candidate)}
          onRemove={() => review.removeRow(row.id)}
          row={row}
        />
      ))}
    </>
  );
};
