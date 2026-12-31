import { useState } from "react";
import type { FunctionComponent, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";

import { FramePart } from "@/components/frame-part";
import { QuerySuspenseBoundary } from "@/components/query-suspense-boundary";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import {
  classifyFailedChunkLoad,
  isStaleDeploymentLoadError,
} from "@/lib/preload-error-recovery";
import { queryView } from "@/lib/query-view.logic";
import { useResourceQuery } from "@/lib/workspace-realtime";

type FileChatOverlayErrorFallbackProps = {
  error: Error;
  onDismiss: () => void;
  onRetry: () => void;
};

/**
 * Says which part of the page failed. A chunk removed by a deploy cannot be
 * fetched again by the old page, so that case offers a reload; anything else
 * offers a fresh attempt. The chat is optional, so the bar can always be
 * dismissed and leave the document readable without it.
 */
export const FileChatOverlayErrorFallback = ({
  error,
  onDismiss,
  onRetry,
}: FileChatOverlayErrorFallbackProps) => {
  const t = useTranslations();
  const chunkShapedError = isStaleDeploymentLoadError(error);
  // The boundary mounts this fallback once per failure. The answer holds while
  // it is on screen and is dropped when it unmounts, so the next failure is
  // classified anew instead of reusing an earlier answer (the query cache
  // hashes Error objects as {}, so the error cannot tell failures apart).
  const classification = useResourceQuery({
    queryKey: ["failed-document-chat-chunk"],
    queryFn: classifyFailedChunkLoad,
    enabled: chunkShapedError,
    gcTime: 0,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    resourceReads: { type: "independent" },
  });
  const classificationView = queryView(classification);
  const confirmedBuildSkew =
    classificationView.type === "items" &&
    classificationView.items.type === "build-skew";
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-4">
      <RecoverableErrorStatus
        className="bg-background/95 pointer-events-auto flex items-center gap-3 rounded-md border px-3 py-2 shadow-sm"
        message={t(
          confirmedBuildSkew ? "chat.overlayUpdated" : "chat.overlayLoadFailed",
        )}
        messageClassName="text-muted-foreground text-sm"
        actions={
          <>
            {confirmedBuildSkew ? (
              <Button
                onClick={() => window.location.reload()}
                size="sm"
                variant="outline"
              >
                {t("common.reload")}
              </Button>
            ) : (
              <Button onClick={onRetry} size="sm" variant="outline">
                {t("common.tryAgain")}
              </Button>
            )}
            <Button
              aria-label={t("common.dismiss")}
              onClick={onDismiss}
              size="icon-sm"
              variant="ghost"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </Button>
          </>
        }
      />
    </div>
  );
};

type FileChatOverlayBoundaryProps<P extends object> = {
  area: string;
  load: () => Promise<{ default: FunctionComponent<P> }>;
  props: P;
  /** The document the overlay belongs to; a dismissal holds for it. */
  overlayKey: string;
  /** Holds the overlay's place while its chunk loads. */
  pending: ReactNode;
};

/**
 * Error boundary for the optional chat overlay. A failure is named, and once
 * dismissed the overlay stays unmounted for that document, so the reader
 * underneath keeps working without it.
 */
export const FileChatOverlayBoundary = <P extends object>({
  area,
  load,
  props,
  overlayKey,
  pending,
}: FileChatOverlayBoundaryProps<P>) => {
  const t = useTranslations();
  const dismiss = () =>
    setDismissedOverlayKeys((keys) => new Set(keys).add(overlayKey));
  const [dismissedOverlayKeys, setDismissedOverlayKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());

  if (dismissedOverlayKeys.has(overlayKey)) {
    return null;
  }

  return (
    <QuerySuspenseBoundary
      area={area}
      errorFallback={({ reset, error }) => (
        <FileChatOverlayErrorFallback
          error={error}
          onDismiss={dismiss}
          onRetry={reset}
        />
      )}
      resetKeys={[overlayKey]}
      suspenseFallback={pending}
    >
      <FramePart
        key={overlayKey}
        load={load}
        props={props}
        pending={pending}
        place={{
          wrap: (notice) => (
            <div className="bg-background absolute inset-x-0 bottom-0 z-10 flex items-center">
              {notice}
              <Button
                aria-label={t("common.dismiss")}
                onClick={dismiss}
                size="icon-sm"
                variant="ghost"
              >
                <XIcon aria-hidden="true" className="size-4" />
              </Button>
            </div>
          ),
        }}
      />
    </QuerySuspenseBoundary>
  );
};
