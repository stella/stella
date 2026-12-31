import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BUNDLE_LIMITS } from "@stll/api-contract/pdf-bundle";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { ScrollArea, ScrollAreaContent } from "@stll/ui/scroll-area";

import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { fileOptions } from "@/lib/files/queries";
import { generatePdfBundle } from "@/lib/pdf/bundle/bundle-client";
import type {
  BatesNumbering,
  BundleNumbering,
  BundleSource,
} from "@/lib/pdf/bundle/bundle-protocol";
import { downloadFile } from "@/lib/utils";

import { BundleDocumentFields } from "./bundle-document-fields";
import type { BundleDetails } from "./bundle-document-fields";
import { BundleNumberingControls } from "./bundle-numbering-controls";
import { BundlePreview } from "./bundle-preview";

export type PdfBundleSource = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
  fileName: string;
  mimeType?: string;
  pdfFileId?: string;
  sizeBytes?: number;
  title?: string;
  label?: string;
  group?: string;
};

type PdfBundleDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "bates" | "bundle";
  sources: PdfBundleSource[];
  onSourcesChange?: (sources: PdfBundleSource[]) => void;
};

const DEFAULT_NUMBERING = {
  type: "bates",
  prefix: "",
  start: 1,
  digits: 6,
  position: "bottom-right",
  font: "Helvetica",
  size: 10,
  margin: 24,
} satisfies BundleNumbering;

const sourceSignature = (
  sources: PdfBundleSource[],
  numbering: BundleNumbering,
  details: BundleDetails,
) => JSON.stringify({ sources, numbering, details });

/** Configure, preview, and download a generated copy without changing source files. */
export const PdfBundleDialog = ({
  open,
  onOpenChange,
  mode,
  sources,
  onSourcesChange,
}: PdfBundleDialogProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const abortRef = useRef<AbortController | null>(null);
  const [numbering, setNumbering] =
    useState<BundleNumbering>(DEFAULT_NUMBERING);
  const [details, setDetails] = useState<BundleDetails>(() => ({
    title: t("workspaces.pdf.bundle.defaultTitle"),
    subtitle: "",
    indexTitle: t("workspaces.pdf.bundle.defaultIndexTitle"),
    cover: true,
    index: true,
    bookmarks: true,
  }));
  const [preview, setPreview] = useState<
    { blob: Blob; fileName: string; signature: string } | undefined
  >();
  const [busy, setBusy] = useState(false);
  const signature = sourceSignature(sources, numbering, details);
  const currentPreview = preview?.signature === signature ? preview : undefined;
  const singleSource = sources.at(0);

  const heading =
    mode === "bates"
      ? t("workspaces.pdf.bundle.addBatesNumbers")
      : t("workspaces.pdf.bundle.createBundle");

  const mutateNumbering = (
    update: (current: BundleNumbering) => BundleNumbering,
  ) => {
    abortRef.current?.abort();
    setPreview(undefined);
    setNumbering(update);
  };

  const mutateDetails = (update: Partial<BundleDetails>) => {
    abortRef.current?.abort();
    setPreview(undefined);
    setDetails((current) => ({ ...current, ...update }));
  };
  const updateSources = (next: PdfBundleSource[]) => {
    abortRef.current?.abort();
    setPreview(undefined);
    onSourcesChange?.(next);
  };

  const generate = async () => {
    if (sources.length === 0 || (mode === "bates" && sources.length !== 1)) {
      return;
    }
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setBusy(true);
    const result = await Result.tryPromise(async () => {
      if (
        sources.length > BUNDLE_LIMITS.files ||
        sources.reduce((total, source) => total + (source.sizeBytes ?? 0), 0) >
          BUNDLE_LIMITS.bytes
      ) {
        return { status: "failed", code: "limit" } as const;
      }
      const loaded: BundleSource[] = [];
      let totalBytes = 0;
      for (const source of sources) {
        if (controller.signal.aborted) {
          return { status: "failed", code: "cancelled" } as const;
        }
        const file = await queryClient.query(
          fileOptions({
            fieldId: source.fieldId,
            purpose: source.pdfFileId ? "display" : "download",
            workspaceId: source.workspaceId,
          }),
        );
        totalBytes += file.buffer.byteLength;
        if (totalBytes > BUNDLE_LIMITS.bytes) {
          return { status: "failed", code: "limit" } as const;
        }
        loaded.push({
          file: new Blob([file.buffer], { type: PDF_MIME_TYPE }),
          title: source.title?.trim() || source.fileName,
          label: source.label ?? "",
          group: source.group ?? "",
        });
      }
      if (controller.signal.aborted) {
        return { status: "failed", code: "cancelled" } as const;
      }
      const firstLoaded = loaded.at(0);
      if (mode === "bates") {
        if (!firstLoaded) {
          return { status: "failed", code: "invalid" } as const;
        }
        const batesNumbering: BatesNumbering =
          numbering.type === "bates"
            ? numbering
            : {
                type: "bates",
                prefix: "",
                start: numbering.start,
                digits: DEFAULT_NUMBERING.digits,
                position: numbering.position,
                font: numbering.font,
                size: numbering.size,
                margin: numbering.margin,
              };
        return await generatePdfBundle(
          {
            type: "bates",
            source: firstLoaded.file,
            numbering: batesNumbering,
          },
          controller.signal,
        );
      }
      return await generatePdfBundle(
        {
          type: "bundle",
          sources: loaded,
          title:
            details.title.trim() || t("workspaces.pdf.bundle.defaultTitle"),
          subtitle: details.subtitle,
          indexTitle: details.indexTitle,
          cover: details.cover,
          index: details.index,
          bookmarks: details.bookmarks,
          numbering,
        },
        controller.signal,
      );
    });
    if (abortRef.current === controller) {
      abortRef.current = null;
      setBusy(false);
    }
    if (controller.signal.aborted) {
      return;
    }
    if (Result.isError(result)) {
      notifyUserError(result.error, t("workspaces.pdf.bundle.failed"));
      return;
    }
    const reply = result.value;
    if (reply.status === "failed") {
      notifyUserError(reply.code, t(`workspaces.pdf.bundle.${reply.code}`));
      return;
    }
    const blob = new Blob([reply.bytes], { type: PDF_MIME_TYPE });
    const outputTitle =
      details.title.trim() || t("workspaces.pdf.bundle.defaultTitle");
    const fileName =
      mode === "bates"
        ? `${singleSource?.fileName.replace(/\.pdf$/iu, "") ?? "document"}-bates.pdf`
        : `${outputTitle}.pdf`;
    setPreview({ blob, fileName, signature });
  };

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) {
          abortRef.current?.abort();
        }
        onOpenChange(next);
      }}
      open={open}
    >
      {open && (
        <DialogPopup className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{heading}</DialogTitle>
            <DialogDescription>
              {t("workspaces.pdf.bundle.description")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="min-h-0">
            <ScrollArea axis="vertical" className="max-h-[75dvh]">
              <ScrollAreaContent>
                <div className="flex flex-col gap-4 p-4">
                  {mode === "bundle" && (
                    <BundleDocumentFields
                      details={details}
                      sources={sources}
                      onDetailsChange={mutateDetails}
                      onSourcesChange={updateSources}
                    />
                  )}
                  <BundleNumberingControls
                    mode={mode}
                    numbering={numbering}
                    onChange={mutateNumbering}
                  />
                  {currentPreview && (
                    <BundlePreview
                      key={currentPreview.signature}
                      blob={currentPreview.blob}
                      fileName={currentPreview.fileName}
                    />
                  )}
                </div>
              </ScrollAreaContent>
            </ScrollArea>
          </DialogPanel>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            others={[
              currentPreview && (
                <Button
                  key="download"
                  onClick={() =>
                    downloadFile(
                      currentPreview.blob,
                      currentPreview.fileName,
                      "non-word",
                    )
                  }
                  variant="outline"
                >
                  {t("workspaces.pdf.bundle.download")}
                </Button>
              ),
            ]}
            main={
              <Button
                disabled={busy}
                disabledReason={busy ? t("common.preparing") : undefined}
                loading={busy}
                onClick={() => detached(generate(), "pdf-bundle.generate")}
              >
                {t("workspaces.pdf.bundle.generatePreview")}
              </Button>
            }
          />
        </DialogPopup>
      )}
    </Dialog>
  );
};
