import { type ComponentProps, useRef, useState } from "react";

import { Result } from "better-result";
import { Alert } from "react-native";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";
import { Sheet } from "@stll/ui/sheet";

import { ReadOnlyPages } from "@/components/document-viewer/read-only-pages";
import {
  canPreviewFiles,
  discardOpenedFile,
  downloadDocument,
  type OpenedFile,
} from "@/native/document-files";
import type { ApiError } from "@/state/api-request";
import { isOffline, viewerFor } from "@/state/document-file";

type DeliveredLink = Result<
  {
    readonly presignedUrl: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly encrypted?: boolean | undefined;
  },
  ApiError
>;

/**
 * Opens a file the server hands out as a short-lived link (the original, or
 * a part of it) in the reader or system preview, one at a time. `opening` names the
 * file being fetched, so its control can show that it is busy.
 */
export const useOpenDeliveredFile = (
  showPreview: (file: OpenedFile) => Promise<void>,
) => {
  const t = useTranslations("document");
  const [opening, setOpening] = useState<string | null>(null);
  const [pages, setPages] = useState<Extract<
    ComponentProps<typeof ReadOnlyPages>["source"],
    { type: "file" }
  > | null>(null);
  const showing = useRef<OpenedFile | null>(null);
  const release = () => {
    if (showing.current !== null) {
      discardOpenedFile(showing.current);
      showing.current = null;
    }
  };
  const close = () => {
    release();
    setPages(null);
    setOpening(null);
  };
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useMountEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      release();
    };
  });

  // Each await can outlive the screen; read the ref afresh after every one.
  const isMounted = () => mounted.current;
  const open = async (key: string, read: () => Promise<DeliveredLink>) => {
    if (inFlight.current || showing.current !== null) {
      return;
    }
    inFlight.current = true;
    setOpening(key);
    let opened: OpenedFile | null = null;
    try {
      const link = await read();
      if (!isMounted()) {
        return;
      }
      if (Result.isError(link)) {
        Alert.alert(
          t("failedTitle"),
          t(isOffline(link.error) ? "failure.offline" : "failure.failed"),
        );
        return;
      }
      const { fileName, mimeType, encrypted } = link.value;
      const kind = viewerFor(mimeType, fileName, encrypted);
      if (kind === "quick-look" && !canPreviewFiles()) {
        Alert.alert(t("failedTitle"), t("failure.android"));
        return;
      }
      const downloaded = await downloadDocument(
        link.value.presignedUrl,
        link.value.fileName,
      );
      if (Result.isOk(downloaded)) {
        opened = downloaded.value;
        if (isMounted()) {
          if (kind === "quick-look") {
            await showPreview(opened);
          } else {
            showing.current = opened;
            setPages({ type: "file", kind, fileName, opened });
            opened = null;
          }
        }
      } else if (isMounted()) {
        Alert.alert(
          t("failedTitle"),
          t(downloaded.error.offline ? "failure.offline" : "failure.failed"),
        );
      }
    } finally {
      if (opened !== null) {
        discardOpenedFile(opened);
      }
      inFlight.current = false;
      if (isMounted() && showing.current === null) {
        setOpening(null);
      }
    }
  };
  const reader =
    pages === null ? null : (
      <Sheet
        open
        onOpenChange={(next) => {
          if (!next) {
            close();
          }
        }}
      >
        <ReadOnlyPages source={pages} onClose={close} />
      </Sheet>
    );
  return { opening, open, reader };
};
