import { use, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import { attachClosestEdge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge";
import { extractClosestEdge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { preserveOffsetOnSource } from "@atlaskit/pragmatic-drag-and-drop/utils/preserve-offset-on-source";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ScanOptions } from "@stll/scan-engine/types";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Dialog, DialogPopup } from "@stll/ui/dialog";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  CropIcon,
  DownloadIcon,
  DuplicateIcon,
  GripVerticalIcon,
  PlusIcon,
  Redo2Icon,
  RotateCcwIcon,
  RotateCwIcon,
  SaveIcon,
  ScanTextIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Undo2Icon,
} from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import {
  MATTER_TINT_GROUND,
  matterTint,
  resolveMatterColor,
} from "@stll/ui/matter-colors";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Separator } from "@stll/ui/separator";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import type { PdfSignTarget } from "@/components/inspector/pdf-sign-action";
import { readSavedPdfSignTarget } from "@/components/inspector/pdf-signing";
import { useHydrationSafeHotkeyPlatform } from "@/hooks/use-hydration-safe-hotkey-platform";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { fileOptions, filesKeys } from "@/lib/files/queries";
import {
  ENTITY_VERSION_UPLOAD_RESULT,
  uploadEntityVersion,
} from "@/lib/files/upload-entity-version";
import { usePDFDocument } from "@/lib/pdf/hooks/use-pdf-document";
import { pdfDocumentKey } from "@/lib/pdf/manual-redaction.logic";
import { drawCleanScanPage } from "@/lib/pdf/page-editor/clean-scan-canvas";
import type { PageCleanScan } from "@/lib/pdf/page-editor/clean-scan-placement";
import {
  type CleanScanFailure,
  runCleanScan,
} from "@/lib/pdf/page-editor/clean-scan-run";
import {
  MAX_PAGE_EDITOR_PAGES,
  MAX_PAGE_EDITOR_SOURCE_BYTES,
  MAX_PAGE_EDITOR_SOURCES,
} from "@/lib/pdf/page-editor/page-editor-protocol";
import { transformPDFInWorker } from "@/lib/pdf/page-editor/page-editor-worker-client";
import { PDFBrowserUnsupported } from "@/lib/pdf/pdf-browser-unsupported";
import { destroyPDFDocument } from "@/lib/pdf/pdf-cleanup";
import { usePDFStore } from "@/lib/pdf/pdf-context";
import type { PageInfo } from "@/lib/pdf/pdf-context";
import type { PDFViewerError } from "@/lib/pdf/pdf-errors";
import { loadPDF } from "@/lib/pdf/pdf-loader";
import type { PDFDocument } from "@/lib/pdf/pdf-loader";
import { getCanvasSize, getDevicePixelRatio } from "@/lib/pdf/utils";
import { downloadFile } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";
import { workspaceOptions } from "@/lib/workspaces/queries";
import { entityVersionsKeys } from "@/lib/workspaces/queries/entity-versions";

import {
  isKnownUnrecognizedReason,
  PageOrganizerCleanScan,
} from "./page-organizer-clean-scan";
import type { CleanScanPageContext } from "./page-organizer-clean-scan";
import { PageOrganizerCrop } from "./page-organizer-crop";
import { PageOrganizerSignAction } from "./page-organizer-sign";
import type { PageOrganizerSign } from "./page-organizer-sign";
import {
  createPageOrganizerOperationOwner,
  createPageOrganizerUploadOwner,
} from "./page-organizer-upload.logic";
import type { OrganizerOperationRequest } from "./page-organizer-upload.logic";
import {
  createPageOrganizerState,
  DEFAULT_CLEAN_SCAN_OPTIONS,
  getPageMoveDestination,
  isPageOrganizerDirty,
  type OrganizerPage,
  pageCleanScan,
  type PageDropEdge,
  type PageOrganizerState,
  type PageRotation,
  reducePageOrganizer,
  transformPagePlanEntries,
} from "./page-organizer.logic";

const ORIGINAL_SOURCE_ID = "original";
const PAGE_DRAG_TYPE = "pdf-page";
const THUMBNAIL_WIDTH = 176;
// Each reviewed page holds its cleaned image until the review closes; this
// keeps one review's memory bounded.
const MAX_CLEAN_SCAN_PAGES = 50;

const loadScanEngine = async () =>
  (await import("@stll/scan-engine")).scanEngine;

const isRenderCancellation = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "AbortError" || error.name === "RenderingCancelledException");

type AddedSource = {
  id: string;
  bytes: ArrayBuffer;
  document: PDFDocument;
  pageInfos: readonly PageInfo[];
};

type EditorOperation =
  { type: "idle" } | { type: "transforming" } | { type: "uploading" };

type PDFPageOrganizerProps = {
  canSaveVersion: boolean;
  entityId: string;
  fieldId: string;
  fileName: string;
  onClose: () => void;
  /** Signing from the footer; `null` where the open version cannot be signed. */
  pdfSign: PageOrganizerSign | null;
  workspaceId: string;
};

type LoadedPDFPageOrganizerProps = PDFPageOrganizerProps & {
  matterColor: string;
  originalBytes: ArrayBuffer;
  sourcePages: ReadonlyMap<string, PageInfo>;
};

type ResolveOrganizerSourceDocumentOptions = {
  providerDocument: PDFDocument | null;
  sourceDocumentResult: Result<PDFDocument, PDFViewerError>;
};

const resolveOrganizerSourceDocument = ({
  providerDocument,
  sourceDocumentResult,
}: ResolveOrganizerSourceDocumentOptions): PDFDocument => {
  if (Result.isOk(sourceDocumentResult)) {
    return sourceDocumentResult.value;
  }
  if (providerDocument !== null) {
    return providerDocument;
  }
  throw sourceDocumentResult.error;
};

const normalizePDFRotation = (degrees: number): PageRotation => {
  const normalized = ((degrees % 360) + 360) % 360;
  switch (normalized) {
    case 0:
    case 90:
    case 180:
    case 270:
      return normalized;
    default:
      return 0;
  }
};

const safePDFBaseName = (fileName: string): string => {
  const withoutExtension = fileName.replace(/\.pdf$/iu, "");
  const invalidCharacters = new Set('<>:"/\\|?*');
  let safe = "";
  for (const character of withoutExtension) {
    const codePoint = character.codePointAt(0);
    safe +=
      invalidCharacters.has(character) ||
      (codePoint !== undefined && codePoint < 32)
        ? "-"
        : character;
  }
  safe = safe.trim();
  return safe.length > 0 ? safe : "document";
};

const makeFile = (bytes: ArrayBuffer, name: string) =>
  new File([bytes], name, { type: "application/pdf" });

const withCleanup = async <T,>(
  operation: () => Promise<T>,
  cleanup: () => void,
): Promise<T> => operation().finally(cleanup);

type ConfigureThumbnailCanvasOptions = {
  canvas: HTMLCanvasElement;
  height: number;
  viewportHeight: number;
  viewportWidth: number;
  width: number;
};

const configureThumbnailCanvas = ({
  canvas,
  height,
  viewportHeight,
  viewportWidth,
  width,
}: ConfigureThumbnailCanvasOptions): void => {
  canvas.width = width;
  canvas.height = height;
  canvas.style.aspectRatio = `${viewportWidth} / ${viewportHeight}`;
};

type LoadAddedSourcesOptions = {
  canAdd: (pageCount: number) => boolean;
  files: readonly File[];
  index?: number | undefined;
  isMounted: () => boolean;
  onAdded: (source: AddedSource) => void;
  onLimitExceeded: () => void;
  onUnsupported: () => void;
};

const loadAddedSources = async ({
  canAdd,
  files,
  index = 0,
  isMounted,
  onAdded,
  onLimitExceeded,
  onUnsupported,
}: LoadAddedSourcesOptions): Promise<void> => {
  const file = files.at(index);
  if (!file) {
    return;
  }

  const bytes = await file.arrayBuffer();
  const sourceId = createUuid();
  const result = await loadPDF({
    fileId: sourceId,
    buffer: bytes,
    pageSource: "portfolio",
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  if (!isMounted()) {
    await destroyPDFDocument(result.value);
    return;
  }
  if (result.value.isXfa || result.value.attachmentLabels.size > 0) {
    await destroyPDFDocument(result.value);
    onUnsupported();
  } else if (!canAdd(result.value.pageCount)) {
    await destroyPDFDocument(result.value);
    onLimitExceeded();
  } else {
    const pages = await result.value.materializeAllPages();
    if (Result.isError(pages)) {
      await destroyPDFDocument(result.value);
    }
    const resolvedPages = readQueryResult(pages);
    if (!isMounted()) {
      await destroyPDFDocument(result.value);
      return;
    }
    onAdded({
      id: sourceId,
      bytes,
      document: result.value,
      pageInfos: [...resolvedPages.values()],
    });
  }

  await loadAddedSources({
    canAdd,
    files,
    index: index + 1,
    isMounted,
    onAdded,
    onLimitExceeded,
    onUnsupported,
  });
};

const downloadOutput = ({
  baseName,
  output,
}: {
  baseName: string;
  output: ArrayBuffer;
}) => {
  downloadFile(
    new Blob([output], { type: "application/pdf" }),
    `${baseName}.pdf`,
  );
};

type AuthorizePDFOrganizerExportOptions = {
  fieldId: string;
  workspaceId: string;
};

const authorizePDFOrganizerExport = async ({
  fieldId,
  workspaceId,
}: AuthorizePDFOrganizerExportOptions): Promise<void> => {
  const response = await api
    .files({ workspaceId })
    .url({ fieldId })
    .get({ query: { purpose: "download" } });
  unwrapApiResponse(response);
};

type PageThumbnailProps = {
  /** Drawn instead of the source page once a cleaned scan is applied. */
  cleanScan: PageCleanScan | undefined;
  page: OrganizerPage;
  pageInfo: PageInfo;
};

const PageThumbnail = ({ cleanScan, page, pageInfo }: PageThumbnailProps) => {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  // Without IntersectionObserver every thumbnail renders at once.
  const [shouldRender, setShouldRender] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  useExternalSyncEffect(() => {
    if (!container || shouldRender) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) {
          return;
        }
        setShouldRender(true);
        observer.disconnect();
      },
      { rootMargin: "600px" },
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, [container, shouldRender]);

  useExternalSyncEffect(() => {
    if (!canvas || pageInfo.proxy.destroyed) {
      return undefined;
    }
    if (cleanScan) {
      drawCleanScanPage({
        canvas,
        rotation: page.rotation,
        scan: cleanScan,
        widthPx: THUMBNAIL_WIDTH * getDevicePixelRatio(),
      });
      return undefined;
    }

    const unscaled = pageInfo.proxy.getViewport({
      rotation: page.rotation,
      scale: 1,
    });
    const scale = THUMBNAIL_WIDTH / unscaled.width;
    const viewport = pageInfo.proxy.getViewport({
      rotation: page.rotation,
      scale,
    });
    const size = getCanvasSize(viewport);
    configureThumbnailCanvas({
      canvas,
      height: size.height,
      viewportHeight: viewport.height,
      viewportWidth: viewport.width,
      width: size.width,
    });
    const renderTask = pageInfo.proxy.render({
      canvas,
      viewport,
    });
    detached(
      renderTask.promise.catch((error: unknown) => {
        if (!isRenderCancellation(error)) {
          throw error;
        }
      }),
      "pdf-page-organizer.render-thumbnail",
    );
    return () => renderTask.cancel();
  }, [canvas, cleanScan, page.rotation, pageInfo.proxy]);

  const crop = page.crop;
  const cropTop = crop ? (1 - crop.y - crop.height) * 100 : 0;
  const display = pageInfo.proxy.getViewport({
    scale: 1,
    rotation: page.rotation,
  });

  return (
    <div
      className="bg-muted flex min-h-44 w-full items-center justify-center overflow-hidden rounded-sm"
      ref={setContainer}
    >
      {shouldRender && (
        <div
          className="relative"
          dir="ltr"
          style={{
            aspectRatio: `${display.width} / ${display.height}`,
            width: `min(100%, calc(16rem * ${display.width / display.height}))`,
          }}
        >
          <canvas className="bg-card block size-full" ref={setCanvas} />
          {crop && (
            <div
              className="border-primary pointer-events-none absolute border-2 shadow-[0_0_0_999px_rgb(0_0_0/0.42)]"
              style={{
                height: `${crop.height * 100}%`,
                left: `${crop.x * 100}%`,
                top: `${cropTop}%`,
                width: `${crop.width * 100}%`,
              }}
            />
          )}
        </div>
      )}
    </div>
  );
};

type PageMoveOptions = {
  draggedPageId: string;
  edge: PageDropEdge;
  targetPageId: string;
};

type OrganizerPageCardProps = {
  busyReason: string | undefined;
  cleanScan: PageCleanScan | undefined;
  getDropDestination: (options: PageMoveOptions) => number | null;
  index: number;
  isBusy: boolean;
  isSelected: boolean;
  onMove: (options: PageMoveOptions) => void;
  onMoveStep: (pageId: string, direction: "backward" | "forward") => void;
  onSelect: (pageId: string, range: boolean, toggle: boolean) => void;
  page: OrganizerPage;
  pageInfo: PageInfo;
  selectedPageIds: readonly string[];
};

const OrganizerPageCard = ({
  busyReason,
  cleanScan,
  getDropDestination,
  index,
  isBusy,
  isSelected,
  onMove,
  onMoveStep,
  onSelect,
  page,
  pageInfo,
  selectedPageIds,
}: OrganizerPageCardProps) => {
  const tPageEditor = useTranslations("workspaces.pdf.pageEditor");
  const format = useFormatter();
  const [card, setCard] = useState<HTMLElement | null>(null);
  const [handle, setHandle] = useState<HTMLButtonElement | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    edge: PageDropEdge;
    pageNumber: number;
  } | null>(null);
  const handleMove = useLatestCallback(onMove);
  const getDestination = useLatestCallback(getDropDestination);
  const pageNumber = format.number(index + 1);
  const pageLabel = tPageEditor("pageNumber", { number: pageNumber });

  useExternalSyncEffect(() => {
    if (!card || !handle) {
      return undefined;
    }
    return combine(
      draggable({
        canDrag: () => !isBusy,
        element: card,
        dragHandle: handle,
        getInitialData: () =>
          withDragAnnouncementData(
            {
              type: PAGE_DRAG_TYPE,
              pageId: page.id,
              movingPageIds: isSelected ? selectedPageIds : [page.id],
            },
            pageLabel,
          ),
        onGenerateDragPreview: ({ location, nativeSetDragImage }) => {
          setCustomNativeDragPreview({
            nativeSetDragImage,
            getOffset: preserveOffsetOnSource({
              element: card,
              input: location.current.input,
            }),
            render: ({ container }) => {
              const clone = card.cloneNode(true);
              if (!(clone instanceof HTMLElement)) {
                return;
              }
              clone.style.width = `${card.getBoundingClientRect().width}px`;
              container.append(clone);
            },
          });
        },
      }),
      dropTargetForElements({
        element: card,
        canDrop: ({ source }) => {
          const movingPageIds = source.data["movingPageIds"];
          return (
            !isBusy &&
            source.data["type"] === PAGE_DRAG_TYPE &&
            Array.isArray(movingPageIds) &&
            !movingPageIds.includes(page.id)
          );
        },
        getData: ({ input, element }) =>
          attachClosestEdge(
            withDropAnnouncementData({}, { type: "reorder", name: pageLabel }),
            { input, element, allowedEdges: ["left", "right"] },
          ),
        onDragEnter: ({ self, source }) => {
          const draggedPageId = source.data["pageId"];
          const closestEdge = extractClosestEdge(self.data);
          if (
            typeof draggedPageId !== "string" ||
            (closestEdge !== "left" && closestEdge !== "right")
          ) {
            return;
          }
          const edge = closestEdge === "left" ? "before" : "after";
          const destination = getDestination({
            draggedPageId,
            edge,
            targetPageId: page.id,
          });
          setDropIndicator(
            destination === null ? null : { edge, pageNumber: destination },
          );
        },
        onDrag: ({ self, source }) => {
          const draggedPageId = source.data["pageId"];
          const closestEdge = extractClosestEdge(self.data);
          if (
            typeof draggedPageId !== "string" ||
            (closestEdge !== "left" && closestEdge !== "right")
          ) {
            return;
          }
          const edge = closestEdge === "left" ? "before" : "after";
          const destination = getDestination({
            draggedPageId,
            edge,
            targetPageId: page.id,
          });
          setDropIndicator((current) => {
            if (destination === null) {
              return null;
            }
            if (current?.edge === edge && current.pageNumber === destination) {
              return current;
            }
            return { edge, pageNumber: destination };
          });
        },
        onDragLeave: () => setDropIndicator(null),
        onDrop: ({ self, source }) => {
          setDropIndicator(null);
          const draggedPageId = source.data["pageId"];
          const closestEdge = extractClosestEdge(self.data);
          if (
            typeof draggedPageId === "string" &&
            (closestEdge === "left" || closestEdge === "right")
          ) {
            handleMove({
              draggedPageId,
              edge: closestEdge === "left" ? "before" : "after",
              targetPageId: page.id,
            });
          }
        },
      }),
    );
  }, [
    card,
    getDestination,
    handle,
    handleMove,
    isBusy,
    isSelected,
    page.id,
    pageLabel,
    selectedPageIds,
  ]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      onMoveStep(page.id, "backward");
    }
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      onMoveStep(page.id, "forward");
    }
  };

  return (
    <li className="relative min-w-0" ref={setCard}>
      {dropIndicator && (
        <div
          className={cn(
            "bg-primary pointer-events-none absolute inset-y-0 z-30 w-0.5 rounded-full",
            dropIndicator.edge === "before" ? "-start-2" : "-end-2",
          )}
        >
          <span className="bg-primary text-primary-foreground text-3xs absolute start-1/2 top-2 -translate-x-1/2 rounded-full px-1.5 py-0.5 leading-none font-medium whitespace-nowrap shadow-sm">
            {tPageEditor("pageNumber", {
              number: format.number(dropIndicator.pageNumber),
            })}
          </span>
        </div>
      )}
      <article
        aria-label={pageLabel}
        className={cn(
          "bg-card group relative overflow-hidden rounded-lg border p-2 shadow-xs",
          isSelected && "border-primary ring-primary/30 ring-2",
        )}
        dir="ltr"
      >
        <div className="absolute inset-x-2 top-2 z-10 flex items-center justify-between">
          <div className="bg-background/90 rounded-md">
            <Label
              className="flex size-11 cursor-pointer justify-center"
              htmlFor={`pdf-page-select-${page.id}`}
            >
              <Checkbox
                aria-label={tPageEditor("selectPage", {
                  number: pageNumber,
                })}
                checked={isSelected}
                id={`pdf-page-select-${page.id}`}
                onCheckedChange={() => onSelect(page.id, false, true)}
              />
            </Label>
          </div>
          <Button
            aria-label={tPageEditor("reorderPage", {
              number: pageNumber,
            })}
            className="bg-background/90 text-foreground [:hover,[data-pressed]]:bg-background/90 size-11 cursor-grab"
            disabled={isBusy}
            disabledReason={busyReason}
            onKeyDown={handleKeyDown}
            ref={setHandle}
            size="icon"
            variant="ghost"
          >
            <GripVerticalIcon />
          </Button>
        </div>
        <Button
          aria-pressed={isSelected}
          className="block w-full"
          onClick={(event) =>
            onSelect(page.id, event.shiftKey, event.metaKey || event.ctrlKey)
          }
          variant="plain"
        >
          <PageThumbnail
            cleanScan={cleanScan}
            page={page}
            pageInfo={pageInfo}
          />
        </Button>
        <div className="flex items-center justify-between gap-2 px-1 pt-2 text-xs">
          <span className="font-medium">{pageLabel}</span>
          <span className="text-muted-foreground flex items-center gap-2">
            {cleanScan && <span>{tPageEditor("cleanScan.cleaned")}</span>}
            {page.rotation !== 0 && (
              <span>{format.number(page.rotation)}°</span>
            )}
          </span>
        </div>
      </article>
    </li>
  );
};

type PdfOrganizerDisabledReasonsOptions = {
  isAddingPDF: boolean;
  operation: EditorOperation;
  selectionEmpty: boolean;
  canSaveVersion: boolean;
  isDirty: boolean;
  tPageEditor: (
    key:
      | "addingPdf"
      | "transforming"
      | "selectPagesFirst"
      | "versionPermissionRequired"
      | "keepOnePage",
  ) => string;
  tCommon: (key: "saving" | "noChangesToSave") => string;
  tHistory: (key: "nothingToUndo" | "nothingToRedo") => string;
};

const pdfOrganizerBusyReason = ({
  isAddingPDF,
  operation,
  tPageEditor,
  tCommon,
}: Pick<
  PdfOrganizerDisabledReasonsOptions,
  "isAddingPDF" | "operation" | "tPageEditor" | "tCommon"
>) => {
  if (isAddingPDF) {
    return tPageEditor("addingPdf");
  }
  switch (operation.type) {
    case "transforming":
      return tPageEditor("transforming");
    case "uploading":
      return tCommon("saving");
    case "idle":
      return undefined;
    default:
      operation satisfies never;
      return panic("Unhandled page organizer operation");
  }
};

const pdfOrganizerDisabledReasons = ({
  isAddingPDF,
  operation,
  selectionEmpty,
  canSaveVersion,
  isDirty,
  tPageEditor,
  tCommon,
  tHistory,
}: PdfOrganizerDisabledReasonsOptions) => {
  const busy = pdfOrganizerBusyReason({
    isAddingPDF,
    operation,
    tPageEditor,
    tCommon,
  });
  const select =
    busy ?? (selectionEmpty ? tPageEditor("selectPagesFirst") : undefined);
  const versionPermission = !canSaveVersion
    ? tPageEditor("versionPermissionRequired")
    : undefined;
  return {
    busy,
    select,
    delete: select ?? tPageEditor("keepOnePage"),
    undo: busy ?? tHistory("nothingToUndo"),
    redo: busy ?? tHistory("nothingToRedo"),
    sign: busy ?? (isDirty ? versionPermission : undefined),
    save: busy ?? versionPermission ?? tCommon("noChangesToSave"),
  };
};

const LoadedPDFPageOrganizer = ({
  canSaveVersion,
  entityId,
  fieldId,
  fileName,
  matterColor,
  onClose,
  originalBytes,
  pdfSign,
  sourcePages,
  workspaceId,
}: LoadedPDFPageOrganizerProps) => {
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("errors");
  const tHistory = useTranslations("legalReader.annotations.history");
  const tPageEditor = useTranslations("workspaces.pdf.pageEditor");
  const format = useFormatter();
  const hotkeyPlatform = useHydrationSafeHotkeyPlatform();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const savedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const uploadOwnerRef = useRef(createPageOrganizerUploadOwner());
  const [operationOwner] = useState(() => createPageOrganizerOperationOwner());
  const cleanScanAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const addedSourceDocumentsRef = useRef(new Set<PDFDocument>());
  const [addedSources, setAddedSources] = useState<AddedSource[]>([]);
  const [state, setState] = useState<PageOrganizerState>(() => {
    const initialPages = [...sourcePages.entries()].map(
      ([id, pageInfo], sourcePageIndex) => ({
        id,
        sourceId: ORIGINAL_SOURCE_ID,
        sourcePageIndex,
        rotation: normalizePDFRotation(pageInfo.proxy.rotate),
      }),
    );
    return createPageOrganizerState({
      pages: initialPages,
    });
  });
  const [operation, setOperation] = useState<EditorOperation>({ type: "idle" });
  const [isAddingPDF, setIsAddingPDF] = useState(false);
  const [isCropOpen, setIsCropOpen] = useState(false);
  const plan = state.history.present;
  const selectedIds = new Set(state.ui.selectedPageIds);
  const isDirty = isPageOrganizerDirty(state);
  const reasons = pdfOrganizerDisabledReasons({
    isAddingPDF,
    operation,
    selectionEmpty: selectedIds.size === 0,
    canSaveVersion,
    isDirty,
    tPageEditor,
    tCommon,
    tHistory,
  });
  const isBusy = reasons.busy !== undefined;
  const navigationBlocker = useUnsavedWork({
    surface: "pdf-page-organizer",
    guard: "confirm-navigation",
    isDirty: isDirty || isBusy,
    shouldBlockNavigation: () => !savedRef.current,
  });
  const documentLimitMessage = tPageEditor("documentLimit", {
    maxPages: format.number(MAX_PAGE_EDITOR_PAGES),
    maxSources: format.number(MAX_PAGE_EDITOR_SOURCES),
  });
  const pageInfoBySource = (() => {
    const bySource = new Map<string, readonly PageInfo[]>();
    bySource.set(ORIGINAL_SOURCE_ID, [...sourcePages.values()]);
    for (const source of addedSources) {
      bySource.set(source.id, source.pageInfos);
    }
    return bySource;
  })();
  const baseName = safePDFBaseName(fileName);

  // React can unmount and remount effects while keeping this state (StrictMode
  // in development), so the setup re-arms what the cleanup revokes.
  useMountEffect(() => {
    isMountedRef.current = true;
    operationOwner.activate();
    return () => {
      isMountedRef.current = false;
      operationOwner.revoke();
      abortRef.current?.abort();
      uploadOwnerRef.current.cancelCurrent();
      cleanScanAbortRef.current?.abort();
      for (const document of addedSourceDocumentsRef.current) {
        detached(
          destroyPDFDocument(document),
          "pdf-page-organizer.destroy-added-source",
        );
      }
    };
  });

  const dispatch = (action: Parameters<typeof reducePageOrganizer>[1]) => {
    setState((current) => reducePageOrganizer(current, action));
  };

  const pageInfoFor = (page: OrganizerPage): PageInfo | undefined =>
    pageInfoBySource.get(page.sourceId)?.at(page.sourcePageIndex);

  const transform = async (
    operationRequest: OrganizerOperationRequest,
    requestedOutputs: string[][],
  ) => {
    const operationToken = operationRequest.operation;
    if (!operationOwner.isCurrent(operationRequest)) {
      return { type: "cancelled" } as const;
    }
    const controller = new AbortController();
    operationOwner.ownController(operationRequest, controller);
    abortRef.current = controller;
    setOperation({ type: "transforming" });
    const outputs = await withCleanup(
      async () =>
        transformPDFInWorker({
          sources: [
            { id: ORIGINAL_SOURCE_ID, bytes: originalBytes },
            ...addedSources.map((source) => ({
              id: source.id,
              bytes: source.bytes,
            })),
          ],
          pages: transformPagePlanEntries(state),
          outputs: requestedOutputs,
          signal: controller.signal,
          operation: operationToken,
          operationRequest,
          isOperationCurrent: (candidate, request) =>
            operationOwner.isLive(candidate) &&
            operationOwner.isCurrent(request),
        }),
      () => {
        operationOwner.releaseController(operationRequest, controller);
        if (abortRef.current === controller) {
          abortRef.current = null;
          setOperation({ type: "idle" });
        }
      },
    );
    return operationOwner.isCurrent(operationRequest)
      ? ({ type: "completed", outputs } as const)
      : ({ type: "cancelled" } as const);
  };

  const reportOperationError = (error: unknown) => {
    if (error instanceof DOMException && error.name === "AbortError") {
      return;
    }
    analytics.captureError(error, {
      fingerprintKey: "LoadedPDFPageOrganizer.runOperation:failure",
      scope: {
        type: "handler",
        handlerId: "LoadedPDFPageOrganizer.runOperation:failure",
      },
    });
    notifyUserError(error, tErrors("actionFailed"));
  };

  const runOperation = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error: unknown) {
      reportOperationError(error);
    }
  };

  const handleAddPDFs = async (files: File[]) => {
    if (1 + addedSources.length + files.length > MAX_PAGE_EDITOR_SOURCES) {
      notifyUserProblem("expected", documentLimitMessage);
      return;
    }
    const totalBytes =
      originalBytes.byteLength +
      addedSources.reduce((sum, source) => sum + source.bytes.byteLength, 0) +
      files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_PAGE_EDITOR_SOURCE_BYTES) {
      notifyUserProblem("expected", tPageEditor("sourceLimit"));
      return;
    }

    setIsAddingPDF(true);
    let acceptedPageCount = plan.pages.length;
    let limitToastShown = false;
    await withCleanup(
      async () =>
        loadAddedSources({
          canAdd: (pageCount) =>
            acceptedPageCount + pageCount <= MAX_PAGE_EDITOR_PAGES,
          files,
          isMounted: () => isMountedRef.current,
          onAdded: (source) => {
            acceptedPageCount += source.pageInfos.length;
            addedSourceDocumentsRef.current.add(source.document);
            setAddedSources((current) => [...current, source]);
            dispatch({
              type: "appendSourcePages",
              pages: source.pageInfos.map((pageInfo, sourcePageIndex) => ({
                id: createUuid(),
                sourceId: source.id,
                sourcePageIndex,
                rotation: normalizePDFRotation(pageInfo.proxy.rotate),
              })),
            });
          },
          onLimitExceeded: () => {
            if (limitToastShown) {
              return;
            }
            limitToastShown = true;
            notifyUserProblem("expected", documentLimitMessage);
          },
          onUnsupported: () => {
            notifyUserProblem("expected", tPageEditor("unsupportedPDF"));
          },
        }),
      () => setIsAddingPDF(false),
    );
  };

  /** Upload the edited PDF as a new version; the caller closes the editor. */
  const saveVersion = async (request: OrganizerOperationRequest) => {
    const transformed = await transform(request, [
      plan.pages.map((page) => page.id),
    ]);
    if (transformed.type === "cancelled") {
      return transformed;
    }
    const [bytes] = transformed.outputs;
    if (!bytes) {
      return { type: "skipped" } as const;
    }
    if (!operationOwner.isCurrent(request)) {
      return { type: "cancelled" } as const;
    }
    setOperation({ type: "uploading" });
    const uploadController = new AbortController();
    operationOwner.ownController(request, uploadController);
    abortRef.current = uploadController;
    const pendingUpload = uploadOwnerRef.current.begin(request);
    return await withCleanup(
      async () => {
        if (!operationOwner.isCurrent(request)) {
          uploadOwnerRef.current.cancel(pendingUpload);
          return { type: "cancelled" } as const;
        }
        const uploadResult = await uploadEntityVersion({
          workspaceId,
          entityId,
          file: makeFile(bytes, `${baseName}.pdf`),
          signal: uploadController.signal,
        });
        switch (uploadResult.type) {
          case ENTITY_VERSION_UPLOAD_RESULT.uploaded:
            break;
          case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
            uploadOwnerRef.current.cancel(pendingUpload);
            return { type: "cancelled" } as const;
          case ENTITY_VERSION_UPLOAD_RESULT.failed:
            // The operation runner owns the report; it also tells an abort
            // from a refusal.
            throw uploadResult.error;
          default:
            uploadResult satisfies never;
            return panic(
              `Unhandled entity version upload: ${String(uploadResult)}`,
            );
        }
        const provisional = uploadOwnerRef.current.prepareCompletion(
          pendingUpload,
          uploadResult,
        );
        if (provisional.type !== "provisional") {
          return provisional;
        }
        if (!operationOwner.isCurrent(request)) {
          uploadOwnerRef.current.cancelCurrent();
          return { type: "cancelled" } as const;
        }
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: entityVersionsKeys.all({ workspaceId, entityId }),
          }),
          queryClient.invalidateQueries({ queryKey: filesKeys.all() }),
        ]);
        if (!operationOwner.isCurrent(request)) {
          uploadOwnerRef.current.cancelCurrent();
          return { type: "cancelled" } as const;
        }
        const outcome = uploadOwnerRef.current.commit(provisional);
        if (outcome.type !== "completed") {
          return outcome;
        }
        stellaToast.add({
          title: tPageEditor("versionSaved"),
          type: "success",
        });
        savedRef.current = true;
        return outcome;
      },
      () => {
        operationOwner.releaseController(request, uploadController);
        if (abortRef.current === uploadController) {
          abortRef.current = null;
          setOperation({ type: "idle" });
        }
      },
    );
  };

  const handleSaveVersion = async () => {
    const request = operationOwner.beginRequest(operationOwner.operation);
    if (
      (await saveVersion(request)).type === "completed" &&
      operationOwner.isCurrent(request)
    ) {
      onClose();
    }
  };

  /**
   * Save the edits, then resolve that exact version from the upload receipt so the
   * sign flow stamps and signs it rather than the version the editor opened.
   */
  const saveVersionForSigning = async (
    request: OrganizerOperationRequest,
    target: PdfSignTarget,
  ): Promise<PdfSignTarget | null> => {
    const result = await Result.tryPromise({
      try: async () => {
        const savedVersion = await saveVersion(request);
        if (savedVersion.type !== "completed") {
          return Result.ok(null);
        }
        const targetResult = await uploadOwnerRef.current.consume(
          request,
          operationOwner,
          savedVersion,
          async (upload) =>
            await readSavedPdfSignTarget({
              entityVersionId: upload.entityVersionId,
              fileId: upload.fileId,
              target,
            }),
        );
        if (!operationOwner.isCurrent(request)) {
          return Result.ok(null);
        }
        if (targetResult === null) {
          return Result.err(
            new ClientOperationError({
              action: "sign-saved-pdf-version",
              message: tPageEditor("signSavedVersionMissing"),
            }),
          );
        }
        return Result.ok(targetResult);
      },
      catch: (cause) => cause,
    }).then(Result.flatten);
    if (Result.isError(result)) {
      reportOperationError(result.error);
      return null;
    }
    return result.value;
  };

  const startCleanScan = (
    pages: readonly OrganizerPage[],
    options: ScanOptions,
  ) => {
    cleanScanAbortRef.current?.abort();
    const controller = new AbortController();
    cleanScanAbortRef.current = controller;
    const runId = createUuid();
    dispatch({
      type: "startCleanScan",
      runId,
      pageIds: pages.map((page) => page.id),
      options,
    });
    const runPages = pages.map((page) => {
      const pageInfo = pageInfoFor(page);
      if (!pageInfo) {
        return panic("Clean scan page has no source");
      }
      return {
        pageId: page.id,
        proxy: pageInfo.proxy,
        rotation: page.rotation,
      };
    });
    const reportFailure = (failure: CleanScanFailure) => {
      analytics.captureError(
        new ClientOperationError({
          action: "clean-scan-page",
          message: `${failure.reason}: ${failure.message}`,
        }),
        {
          fingerprintKey: "LoadedPDFPageOrganizer.cleanScan:failure",
          scope: {
            type: "handler",
            handlerId: "LoadedPDFPageOrganizer.cleanScan:failure",
          },
        },
      );
      dispatch({ type: "cleanScanPageFailed", runId, failure });
    };
    detached(
      (async () => {
        const engine = await Result.tryPromise({
          try: loadScanEngine,
          catch: (cause) =>
            cause instanceof Error
              ? cause.message
              : "The scan engine could not be loaded",
        });
        if (Result.isError(engine)) {
          for (const page of runPages) {
            reportFailure({
              pageId: page.pageId,
              reason: "engine-failure",
              message: engine.error,
            });
          }
          return;
        }
        await runCleanScan({
          engine: engine.value,
          options,
          pages: runPages,
          signal: controller.signal,
          onFailed: reportFailure,
          onReviewed: (review, geometry) => {
            if (
              review.type === "unrecognized" &&
              !isKnownUnrecognizedReason(review.reason)
            ) {
              analytics.captureError(
                new ClientOperationError({
                  action: "clean-scan-page",
                  message: `Unknown unrecognized reason: ${review.reason}`,
                }),
                {
                  fingerprintKey:
                    "LoadedPDFPageOrganizer.cleanScan:unrecognized",
                  scope: {
                    type: "handler",
                    handlerId: "LoadedPDFPageOrganizer.cleanScan:unrecognized",
                  },
                },
              );
            }
            dispatch({
              type: "cleanScanPageReviewed",
              runId,
              review,
              geometry,
            });
          },
        });
      })(),
      "pdf-page-organizer.clean-scan",
    );
  };

  const openCleanScan = () => {
    const pages =
      selectedIds.size > 0
        ? plan.pages.filter((page) => selectedIds.has(page.id))
        : plan.pages;
    if (pages.length > MAX_CLEAN_SCAN_PAGES) {
      notifyUserProblem(
        "expected",
        tPageEditor("cleanScan.pageLimit", {
          max: format.number(MAX_CLEAN_SCAN_PAGES),
        }),
      );
      return;
    }
    startCleanScan(pages, DEFAULT_CLEAN_SCAN_OPTIONS);
  };

  const closeCleanScan = (outcome: "commit" | "cancel") => {
    cleanScanAbortRef.current?.abort();
    cleanScanAbortRef.current = null;
    dispatch({
      type: outcome === "commit" ? "commitCleanScan" : "cancelCleanScan",
    });
  };

  const handleDownload = async () => {
    const pageIds =
      selectedIds.size > 0
        ? plan.pages
            .filter((page) => selectedIds.has(page.id))
            .map((page) => page.id)
        : plan.pages.map((page) => page.id);
    const request = operationOwner.beginRequest(operationOwner.operation);
    const transformed = await transform(request, [pageIds]);
    if (transformed.type === "cancelled") {
      return;
    }
    const [output] = transformed.outputs;
    if (!output) {
      return;
    }
    if (!operationOwner.isCurrent(request)) {
      return;
    }
    await authorizePDFOrganizerExport({ fieldId, workspaceId });
    if (!operationOwner.isCurrent(request)) {
      return;
    }
    downloadOutput({
      baseName:
        selectedIds.size > 0 ? `${baseName} - selected pages` : baseName,
      output,
    });
  };

  const handleMove = ({
    draggedPageId,
    edge,
    targetPageId,
  }: PageMoveOptions) => {
    setState((current) => {
      const withSelection = current.ui.selectedPageIds.includes(draggedPageId)
        ? current
        : reducePageOrganizer(current, {
            type: "replaceSelection",
            pageIds: [draggedPageId],
          });
      return reducePageOrganizer(withSelection, {
        type: "moveSelected",
        edge,
        targetPageId,
      });
    });
  };

  const handleMoveStep = (
    pageId: string,
    direction: "backward" | "forward",
  ) => {
    setState((current) => {
      const withSelection = current.ui.selectedPageIds.includes(pageId)
        ? current
        : reducePageOrganizer(current, {
            type: "replaceSelection",
            pageIds: [pageId],
          });
      return reducePageOrganizer(withSelection, {
        type: "moveSelectedStep",
        direction,
      });
    });
  };

  const downloadLabel = tPageEditor(
    selectedIds.size > 0 ? "downloadSelectedPages" : "downloadCopy",
  );
  const allPagesSelected = selectedIds.size === plan.pages.length;
  const multiSelectModifier = hotkeyPlatform === "mac" ? "Cmd" : "Ctrl";
  const cleanScanSession = state.cleanScan;
  const cleanScanPageContexts = new Map<string, CleanScanPageContext>();
  if (cleanScanSession !== null) {
    for (const [index, page] of plan.pages.entries()) {
      cleanScanPageContexts.set(page.id, {
        pageNumber: format.number(index + 1),
        rotation: page.rotation,
      });
    }
  }
  const chromeStyle = {
    backgroundColor: matterTint(matterColor, MATTER_TINT_GROUND.content),
  };

  return (
    <div className="bg-background flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1 flex-col">
        <div
          className={cn(
            "flex shrink-0 items-center gap-1 border-b px-3",
            TOOLBAR_ROW_HEIGHT,
          )}
          style={chromeStyle}
        >
          <Button
            className="-ms-2"
            disabled={isBusy}
            disabledReason={reasons.busy}
            onClick={() => dispatch({ type: "toggleSelectAll" })}
            size="sm"
            variant="ghost"
          >
            {tPageEditor(allPagesSelected ? "deselectAll" : "selectAll")}
          </Button>
          <Separator className="mx-1 h-6" orientation="vertical" />
          <Button
            aria-label={tPageEditor("rotateLeft")}
            disabled={selectedIds.size === 0 || isBusy}
            disabledReason={reasons.select}
            onClick={() => dispatch({ type: "rotateSelected", degrees: -90 })}
            size="icon-sm"
            tooltip={tPageEditor("rotateLeft")}
            variant="ghost"
          >
            <RotateCcwIcon />
          </Button>
          <Button
            aria-label={tPageEditor("rotateRight")}
            disabled={selectedIds.size === 0 || isBusy}
            disabledReason={reasons.select}
            onClick={() => dispatch({ type: "rotateSelected", degrees: 90 })}
            size="icon-sm"
            tooltip={tPageEditor("rotateRight")}
            variant="ghost"
          >
            <RotateCwIcon />
          </Button>
          <Button
            aria-label={tPageEditor("crop")}
            disabled={selectedIds.size === 0 || isBusy}
            disabledReason={reasons.select}
            onClick={() => setIsCropOpen(true)}
            size="icon-sm"
            tooltip={tPageEditor("crop")}
            variant="ghost"
          >
            <CropIcon />
          </Button>
          <Button
            disabled={isBusy}
            disabledReason={reasons.busy}
            onClick={openCleanScan}
            size="sm"
            tooltip={tPageEditor("cleanScan.scope", {
              count: selectedIds.size,
            })}
            variant="ghost"
          >
            <ScanTextIcon />
            {tPageEditor("cleanScan.heading")}
          </Button>
          <Button
            aria-label={tPageEditor("duplicate")}
            disabled={selectedIds.size === 0 || isBusy}
            disabledReason={reasons.select}
            onClick={() =>
              dispatch({
                type: "duplicateSelected",
                newPageIds: state.ui.selectedPageIds.map(() => createUuid()),
              })
            }
            size="icon-sm"
            tooltip={tPageEditor("duplicate")}
            variant="ghost"
          >
            <DuplicateIcon />
          </Button>
          <Button
            aria-label={tPageEditor("delete")}
            disabled={
              selectedIds.size === 0 ||
              selectedIds.size >= plan.pages.length ||
              isBusy
            }
            disabledReason={reasons.delete}
            onClick={() => dispatch({ type: "deleteSelected" })}
            size="icon-sm"
            tooltip={tPageEditor("delete")}
            variant="ghost"
          >
            <Trash2Icon />
          </Button>
          <div className="ms-auto flex items-center gap-1">
            <Button
              disabled={isBusy}
              disabledReason={reasons.busy}
              loading={isAddingPDF}
              onClick={() => {
                openFilePicker({
                  accept: "application/pdf,.pdf",
                  multiple: true,
                  onPick: (files) => {
                    detached(
                      runOperation(async () => await handleAddPDFs(files)),
                      "pdf-page-organizer.add-pdfs",
                    );
                  },
                });
              }}
              size="sm"
              variant="outline"
            >
              <PlusIcon />
              {tPageEditor("addPDF")}
            </Button>
            <Separator className="mx-1 h-6" orientation="vertical" />
            <Button
              aria-label={tPageEditor("undo")}
              disabled={state.history.past.length === 0 || isBusy}
              disabledReason={reasons.undo}
              onClick={() => dispatch({ type: "undo" })}
              size="icon-sm"
              tooltip={tPageEditor("undo")}
              variant="ghost"
            >
              <Undo2Icon />
            </Button>
            <Button
              aria-label={tPageEditor("redo")}
              disabled={state.history.future.length === 0 || isBusy}
              disabledReason={reasons.redo}
              onClick={() => dispatch({ type: "redo" })}
              size="icon-sm"
              tooltip={tPageEditor("redo")}
              variant="ghost"
            >
              <Redo2Icon />
            </Button>
          </div>
        </div>

        <ScrollArea className="bg-muted/30 min-h-0 flex-1">
          <ol
            aria-label={tPageEditor("pages")}
            className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-x-4 gap-y-2 p-4 sm:p-6"
            dir="ltr"
          >
            {plan.pages.map((page, index) => {
              const pageInfo = pageInfoFor(page);
              if (!pageInfo) {
                return null;
              }
              return (
                <OrganizerPageCard
                  cleanScan={pageCleanScan(state, page)}
                  getDropDestination={(options) =>
                    getPageMoveDestination({
                      ...options,
                      pages: plan.pages,
                      selectedPageIds: state.ui.selectedPageIds,
                    })
                  }
                  busyReason={reasons.busy}
                  index={index}
                  isBusy={isBusy}
                  isSelected={selectedIds.has(page.id)}
                  key={page.id}
                  onMove={handleMove}
                  onMoveStep={handleMoveStep}
                  onSelect={(pageId, range, toggle) => {
                    if (range) {
                      dispatch({ type: "selectRange", pageId });
                      return;
                    }
                    if (
                      !toggle &&
                      selectedIds.size > 0 &&
                      !selectedIds.has(pageId)
                    ) {
                      stellaToast.add({
                        title: tPageEditor("multiSelectHint", {
                          modifier: multiSelectModifier,
                        }),
                        type: "info",
                      });
                    }
                    dispatch(
                      toggle
                        ? { type: "toggleSelection", pageId }
                        : { type: "replaceSelection", pageIds: [pageId] },
                    );
                  }}
                  page={page}
                  pageInfo={pageInfo}
                  selectedPageIds={state.ui.selectedPageIds}
                />
              );
            })}
          </ol>
        </ScrollArea>
      </div>

      <footer
        className={cn(
          "flex shrink-0 items-center gap-3 border-t px-4",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        <p className="text-muted-foreground me-auto flex max-w-2xl items-start gap-2 text-xs">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          {tPageEditor(
            pdfSign === null ? "signatureWarning" : "signatureWarningWithSign",
          )}
        </p>
        <Button
          disabled={isBusy}
          disabledReason={reasons.busy}
          onClick={() => {
            detached(
              runOperation(handleDownload),
              "pdf-page-organizer.download",
            );
          }}
          size="sm"
          variant="outline"
        >
          <DownloadIcon />
          {downloadLabel}
        </Button>
        {pdfSign !== null && (
          <PageOrganizerSignAction
            closeEditor={onClose}
            disabled={isBusy || (isDirty && !canSaveVersion)}
            disabledReason={reasons.sign}
            isDirty={isDirty}
            beginRequest={(operationToken) =>
              operationOwner.beginRequest(operationToken)
            }
            operation={operationOwner.operation}
            saveVersion={async (request) =>
              await saveVersionForSigning(request, pdfSign.target)
            }
            sign={pdfSign}
          />
        )}
        <Button
          disabled={!canSaveVersion || !isDirty || isBusy}
          disabledReason={reasons.save}
          loading={operation.type !== "idle"}
          onClick={() => {
            detached(
              runOperation(handleSaveVersion),
              "pdf-page-organizer.save-version",
            );
          }}
          size="sm"
        >
          <SaveIcon />
          {tPageEditor("saveVersion")}
        </Button>
      </footer>

      <Dialog onOpenChange={setIsCropOpen} open={isCropOpen}>
        <DialogPopup className="max-w-3xl">
          {isCropOpen && (
            <PageOrganizerCrop
              disabled={isBusy}
              disabledReason={reasons.busy}
              pages={plan.pages
                .filter((page) => selectedIds.has(page.id))
                .map((page) => {
                  const pageInfo = pageInfoFor(page);
                  if (!pageInfo) {
                    return panic("Selected crop page has no source");
                  }
                  return { page, pageInfo };
                })}
              onApply={(crops) => {
                dispatch({ type: "setPageCrops", crops });
                setIsCropOpen(false);
              }}
              onReset={() => {
                dispatch({
                  type: "setPageCrops",
                  crops: new Map(
                    state.ui.selectedPageIds.map((id) => [id, null]),
                  ),
                });
                setIsCropOpen(false);
              }}
            />
          )}
        </DialogPopup>
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            closeCleanScan("cancel");
          }
        }}
        open={cleanScanSession !== null}
      >
        <DialogPopup className="max-w-4xl">
          {cleanScanSession !== null && (
            <PageOrganizerCleanScan
              onAction={dispatch}
              onCommit={() => closeCleanScan("commit")}
              onOptionsChange={(options) => {
                const reviewed = new Set(
                  cleanScanSession.review.pages.map((page) => page.pageId),
                );
                startCleanScan(
                  plan.pages.filter((page) => reviewed.has(page.id)),
                  options,
                );
              }}
              pages={cleanScanPageContexts}
              session={cleanScanSession}
            />
          )}
        </DialogPopup>
      </Dialog>

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && navigationBlocker.status === "blocked") {
            navigationBlocker.reset();
          }
        }}
        open={navigationBlocker.status === "blocked"}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{tPageEditor("discardTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tPageEditor("discardDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              {tCommon("cancel")}
            </AlertDialogClose>
            <Button
              disabled={isBusy}
              disabledReason={reasons.busy}
              onClick={() => {
                if (navigationBlocker.status === "blocked") {
                  navigationBlocker.proceed();
                }
              }}
              variant="destructive"
            >
              {tPageEditor("discard")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
};

const UnsupportedPDFPageOrganizer = () => {
  const tPageEditor = useTranslations("workspaces.pdf.pageEditor");
  return (
    <div className="bg-background flex h-full flex-col">
      <div className="flex flex-1 items-center justify-center p-6 text-center">
        <div className="max-w-md space-y-2">
          <TriangleAlertIcon className="text-muted-foreground mx-auto size-8" />
          <h3 className="font-medium">{tPageEditor("unsupportedTitle")}</h3>
          <p className="text-muted-foreground text-sm">
            {tPageEditor("unsupportedDescription")}
          </p>
        </div>
      </div>
    </div>
  );
};

type MaterializingPDFPageOrganizerProps = Omit<
  LoadedPDFPageOrganizerProps,
  "sourcePages"
> & {
  sourceDocument: PDFDocument;
};

const materializedPagesByDocument = new WeakMap<
  PDFDocument,
  ReturnType<PDFDocument["materializeAllPages"]>
>();

const MaterializingPDFPageOrganizer = ({
  sourceDocument,
  ...props
}: MaterializingPDFPageOrganizerProps) => {
  let pagesPromise = materializedPagesByDocument.get(sourceDocument);
  if (pagesPromise === undefined) {
    pagesPromise = sourceDocument.materializeAllPages().then((result) => {
      if (Result.isError(result)) {
        materializedPagesByDocument.delete(sourceDocument);
      }
      return result;
    });
    materializedPagesByDocument.set(sourceDocument, pagesPromise);
  }
  const sourcePages = readQueryResult(use(pagesPromise));
  return <LoadedPDFPageOrganizer {...props} sourcePages={sourcePages} />;
};

export const PDFPageOrganizer = ({
  fieldId,
  workspaceId,
  ...props
}: PDFPageOrganizerProps) => {
  const providerDocument = usePDFStore((state) => state.document);
  const { data: originalFile } = useSuspenseQuery(
    fileOptions({ workspaceId, fieldId }),
  );
  const { data: workspace } = useSuspenseQuery(workspaceOptions(workspaceId));
  const { data: sourceDocumentResult } = usePDFDocument({
    key: { fileId: fieldId, pageSource: "portfolio" },
    context: { buffer: originalFile.buffer },
  });
  if (
    providerDocument === null &&
    Result.isError(sourceDocumentResult) &&
    sourceDocumentResult.error.code === "BROWSER_UNSUPPORTED"
  ) {
    return <PDFBrowserUnsupported />;
  }
  const sourceDocument = resolveOrganizerSourceDocument({
    providerDocument,
    sourceDocumentResult,
  });
  if (
    sourceDocument.isXfa ||
    sourceDocument.attachmentLabels.size > 0 ||
    sourceDocument.pageCount > MAX_PAGE_EDITOR_PAGES ||
    originalFile.buffer.byteLength > MAX_PAGE_EDITOR_SOURCE_BYTES
  ) {
    return <UnsupportedPDFPageOrganizer />;
  }

  return (
    <MaterializingPDFPageOrganizer
      key={`${workspaceId}:${props.entityId}:${fieldId}:${pdfDocumentKey(sourceDocument.document.fingerprints)}`}
      {...props}
      fieldId={fieldId}
      matterColor={resolveMatterColor(workspaceId, workspace.color ?? null)}
      originalBytes={originalFile.buffer}
      sourceDocument={sourceDocument}
      workspaceId={workspaceId}
    />
  );
};
