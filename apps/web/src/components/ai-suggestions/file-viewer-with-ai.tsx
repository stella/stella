import { lazy, useState } from "react";

import { SIDEWAYS_SCROLLER_ATTRIBUTE } from "@stll/ui/sideways-scroller";
import { cn } from "@stll/ui/utils";

import { activeLegalDocumentRef } from "@/components/ai-suggestions/active-legal-document";
import { DockedChatStackProvider } from "@/components/chat/docked-chat-stack";
import { DockedComposerPending } from "@/components/chat/docked-composer";
import type { ChatThreadId } from "@/features/chat/chat-thread-ref-types";

import { FileChatOverlayBoundary } from "./file-chat-overlay-boundary";
import {
  FILE_CHAT_OVERLAY_ACTIVATION,
  FileReviewBarEntity,
} from "./file-viewer-with-ai-config";
import type { FileChatOverlayActivation } from "./file-viewer-with-ai-config";
import type { FileViewerWithAIProps } from "./file-viewer-with-ai.impl";
import { SkillFileComposerLoading } from "./skill-file-composer-loading";

// The actual implementation pulls in `host.tsx`, `file-chat-overlay.tsx`,
// and ultimately `@stll/folio-react`'s AI-suggestion helpers
// (resolveSuggestionAnchor, citation/decoration meta setters). Keeping
// it behind `lazy()` is what stops the Folio editor + Yjs + utif2 graph
// (~490 KB gz) from being preloaded on the homepage. The wrapper just
// keeps the file viewer mounted while the AI overlay chunk is in flight,
// so the visible viewer never pauses or remounts for AI bytes.
const createLazyFileChatOverlayHost = () =>
  lazy(async () => {
    const m = await import("./file-viewer-with-ai.impl");
    return { default: m.FileChatOverlayHost };
  });

// The gated bar carries the docked geometry, the placeholder copy and the
// integration stylesheet, and nothing else, so it stays out of the public
// reader's own chunk without pulling the overlay graph above in behind it.
// A factory for the same reason the host above is one: the type has to be
// rebuilt to retry a failed import.
const createLazyGatedChatComposer = () =>
  lazy(async () => {
    const m = await import("./gated-chat-composer");
    return { default: m.GatedChatComposer };
  });

/**
 * Which activations float a composer over the document, and therefore need the
 * integration stylesheet's trailing reserve so the document's last page can
 * clear it. Total over the union: a new activation answers this before it
 * ships, rather than silently leaving its last paragraphs under the bar.
 */
const ACTIVATION_FLOATS_COMPOSER = {
  active: true,
  deferred: false,
  gated: true,
  pending: true,
} as const satisfies Record<FileChatOverlayActivation, boolean>;

export const FileViewerWithAI = ({
  activeSkillFile,
  overlayActivation = FILE_CHAT_OVERLAY_ACTIVATION.active,
  workspaceId,
  chatThreadId,
  onChatThreadIdChange,
  onActiveDraftChatBound,
  activeFile,
  activeDraft,
  activeExternal,
  activeLegal,
  className,
  docxEditable,
  docxEditSafety,
  docxEditorRef,
  docxComments,
  onDocxCommentsChange,
  presets,
  requestDocxEditMode,
  children,
  fileReviewBar,
}: FileViewerWithAIProps) => {
  const overlayIsActive =
    overlayActivation === FILE_CHAT_OVERLAY_ACTIVATION.active;
  const overlayKey = [
    chatThreadId ?? "mapped-file-chat",
    activeSkillFile?.skillId ?? "",
    activeSkillFile?.path ?? "",
    workspaceId ?? "",
    activeFile?.entityId ?? "",
    activeFile?.fileFieldId ?? "",
    activeDraft?.toolCallId ?? "",
    activeExternal?.url ?? "",
    activeLegal === undefined ? "" : activeLegalDocumentRef(activeLegal).key,
  ].join(":");
  const [LazyFileChatOverlayHost, setLazyFileChatOverlayHost] = useState(
    createLazyFileChatOverlayHost,
  );
  const [LazyGatedChatComposer, setLazyGatedChatComposer] = useState(
    createLazyGatedChatComposer,
  );
  const [overlayThread, setOverlayThread] = useState<{
    overlayKey: string;
    threadId: ChatThreadId | undefined;
  }>(() => ({ overlayKey, threadId: chatThreadId }));
  const activeChatThreadId =
    overlayThread.overlayKey === overlayKey
      ? overlayThread.threadId
      : chatThreadId;
  return (
    <DockedChatStackProvider>
      <div
        className={cn(
          "@container/file-viewer relative h-full w-full",
          className,
        )}
        data-file-viewer-ai={
          ACTIVATION_FLOATS_COMPOSER[overlayActivation] ? "true" : undefined
        }
        data-file-viewer-root="true"
      >
        {children}
        {fileReviewBar}
        {overlayActivation === FILE_CHAT_OVERLAY_ACTIVATION.gated && (
          // Its own boundary, not the active overlay's: a rejected chunk here
          // would otherwise climb to whichever ancestor catches first and take
          // the document down with it, and the reader is the whole page for an
          // anonymous visitor.
          <FileChatOverlayBoundary
            area="gated-chat-composer"
            onRetry={() => {
              // React.lazy caches a rejected thenable. Recreate the lazy type
              // before the boundary resets so a transient chunk failure gets a
              // genuinely fresh import attempt.
              setLazyGatedChatComposer(() => createLazyGatedChatComposer());
            }}
            overlayKey={overlayKey}
            pending={<DockedComposerPending surface="sign-in" />}
          >
            <LazyGatedChatComposer
              activeDraft={activeDraft}
              activeExternal={activeExternal}
              activeFile={activeFile}
              activeLegal={activeLegal}
              docxEditSafety={docxEditSafety}
            />
          </FileChatOverlayBoundary>
        )}
        {overlayActivation === FILE_CHAT_OVERLAY_ACTIVATION.pending && (
          <DockedComposerPending surface="chat" />
        )}
        {overlayIsActive && (
          <FileChatOverlayBoundary
            area="file-chat-overlay"
            onRetry={() => {
              // React.lazy caches a rejected thenable. Recreate the lazy type
              // before the boundary resets so a transient chunk failure gets a
              // genuinely fresh import attempt.
              setLazyFileChatOverlayHost(() => createLazyFileChatOverlayHost());
            }}
            overlayKey={overlayKey}
            pending={
              activeSkillFile === undefined ? (
                <DockedComposerPending surface="chat" />
              ) : (
                <SkillFileComposerLoading path={activeSkillFile.path} />
              )
            }
          >
            <FileReviewBarEntity value={fileReviewBar?.props.entityId ?? null}>
              <LazyFileChatOverlayHost
                activeSkillFile={activeSkillFile}
                activeExternal={activeExternal}
                activeDraft={activeDraft}
                activeFile={activeFile}
                activeLegal={activeLegal}
                chatThreadId={activeChatThreadId}
                docxComments={docxComments}
                docxEditable={docxEditable}
                docxEditSafety={docxEditSafety}
                docxEditorRef={docxEditorRef}
                key={overlayKey}
                onChatThreadIdChange={(threadId) => {
                  setOverlayThread({ overlayKey, threadId });
                  onChatThreadIdChange?.(threadId);
                }}
                onActiveDraftChatBound={onActiveDraftChatBound}
                onDocxCommentsChange={onDocxCommentsChange}
                presets={presets}
                requestDocxEditMode={requestDocxEditMode}
                workspaceId={workspaceId}
              />
            </FileReviewBarEntity>
          </FileChatOverlayBoundary>
        )}
        {docxEditorRef !== undefined && <DocxHorizontalScrollbar />}
      </div>
    </DockedChatStackProvider>
  );
};

const DocxHorizontalScrollbar = () => {
  const trackRef = (track: HTMLDivElement | null) => {
    if (!track?.parentElement) {
      return () => undefined;
    }

    const host = track.parentElement;
    const thumb = track.firstElementChild;
    if (!(thumb instanceof HTMLDivElement)) {
      return () => undefined;
    }

    let scrollElement: HTMLElement | null = null;
    let scrollCleanup = () => undefined;
    let pointerCleanup = () => undefined;

    const updateThumb = () => {
      if (!scrollElement) {
        track.hidden = true;
        return;
      }

      const maxScroll = scrollElement.scrollWidth - scrollElement.clientWidth;
      track.hidden = maxScroll <= 1;
      if (maxScroll <= 1) {
        return;
      }

      const thumbWidth = Math.max(
        (scrollElement.clientWidth / scrollElement.scrollWidth) *
          track.clientWidth,
        24,
      );
      const travel = Math.max(track.clientWidth - thumbWidth, 0);
      const progress = Math.min(
        Math.max(scrollElement.scrollLeft / maxScroll, 0),
        1,
      );
      thumb.style.width = `${String(thumbWidth)}px`;
      thumb.style.transform = `translateX(${String(progress * travel)}px)`;
    };

    const bindScrollElement = () => {
      const nextScrollElement = host.querySelector<HTMLElement>(
        "[data-folio-scroll]",
      );
      if (nextScrollElement === scrollElement) {
        updateThumb();
        return;
      }

      scrollCleanup();
      scrollElement = nextScrollElement;
      if (!scrollElement) {
        track.hidden = true;
        scrollCleanup = () => undefined;
        return;
      }

      const boundScrollElement = scrollElement;
      const previousOverflowX = boundScrollElement.style.overflowX;
      boundScrollElement.style.overflowX = "hidden";
      // A zoomed page is wider than the viewer on purpose; the track below
      // scrolls it sideways in place of the hidden native bar.
      boundScrollElement.setAttribute(SIDEWAYS_SCROLLER_ATTRIBUTE, "");

      const resizeObserver = new ResizeObserver(updateThumb);
      resizeObserver.observe(boundScrollElement);
      resizeObserver.observe(track);
      boundScrollElement.addEventListener("scroll", updateThumb, {
        passive: true,
      });
      const handleWheel = (event: WheelEvent) => {
        let horizontalDelta = 0;
        if (event.shiftKey) {
          horizontalDelta = event.deltaY;
        } else if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
          horizontalDelta = event.deltaX;
        }
        if (horizontalDelta === 0) {
          return;
        }

        const maxScroll =
          boundScrollElement.scrollWidth - boundScrollElement.clientWidth;
        const nextScrollLeft = Math.min(
          Math.max(boundScrollElement.scrollLeft + horizontalDelta, 0),
          maxScroll,
        );
        if (nextScrollLeft === boundScrollElement.scrollLeft) {
          return;
        }

        event.preventDefault();
        boundScrollElement.scrollLeft = nextScrollLeft;
      };
      // Horizontal wheel interception calls preventDefault, so passive: false
      // is required.
      boundScrollElement.addEventListener("wheel", handleWheel, {
        passive: false,
      });
      updateThumb();
      scrollCleanup = () => {
        resizeObserver.disconnect();
        boundScrollElement.removeEventListener("scroll", updateThumb);
        boundScrollElement.removeEventListener("wheel", handleWheel);
        boundScrollElement.style.overflowX = previousOverflowX;
        boundScrollElement.removeAttribute(SIDEWAYS_SCROLLER_ATTRIBUTE);
      };
    };

    const mutationObserver = new MutationObserver(bindScrollElement);
    mutationObserver.observe(host, { childList: true, subtree: true });
    bindScrollElement();

    const setScrollFromPointer = (clientX: number, grabOffset: number) => {
      if (!scrollElement) {
        return;
      }
      const maxScroll = scrollElement.scrollWidth - scrollElement.clientWidth;
      const trackRect = track.getBoundingClientRect();
      const thumbWidth = thumb.getBoundingClientRect().width;
      const travel = Math.max(trackRect.width - thumbWidth, 1);
      const thumbStart = Math.min(
        Math.max(clientX - trackRect.left - grabOffset, 0),
        travel,
      );
      scrollElement.scrollLeft = (thumbStart / travel) * maxScroll;
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (!scrollElement) {
        return;
      }
      pointerCleanup();
      event.preventDefault();
      const thumbRect = thumb.getBoundingClientRect();
      const grabbedThumb = event.target === thumb;
      const grabOffset = grabbedThumb
        ? event.clientX - thumbRect.left
        : thumbRect.width / 2;
      track.setPointerCapture(event.pointerId);
      setScrollFromPointer(event.clientX, grabOffset);

      const handlePointerMove = (moveEvent: PointerEvent) => {
        setScrollFromPointer(moveEvent.clientX, grabOffset);
      };
      const handlePointerUp = (upEvent: PointerEvent) => {
        if (track.hasPointerCapture(upEvent.pointerId)) {
          track.releasePointerCapture(upEvent.pointerId);
        }
        pointerCleanup();
      };
      pointerCleanup = () => {
        track.removeEventListener("pointermove", handlePointerMove);
        track.removeEventListener("pointerup", handlePointerUp);
        track.removeEventListener("pointercancel", handlePointerUp);
      };
      track.addEventListener("pointermove", handlePointerMove);
      track.addEventListener("pointerup", handlePointerUp);
      track.addEventListener("pointercancel", handlePointerUp);
    };

    track.addEventListener("pointerdown", handlePointerDown);
    return () => {
      mutationObserver.disconnect();
      scrollCleanup();
      pointerCleanup();
      track.removeEventListener("pointerdown", handlePointerDown);
    };
  };

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      className="absolute inset-x-1 bottom-[calc(var(--document-panel-bottom-inset,0px)+0.25rem)] z-[100] h-1.5 cursor-pointer"
      dir="ltr"
      hidden
    >
      <div className="bg-foreground/20 absolute inset-y-0 start-0 rounded-full" />
    </div>
  );
};
