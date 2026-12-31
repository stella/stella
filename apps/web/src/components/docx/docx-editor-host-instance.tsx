/**
 * One live Folio instance, portalled into a container the host owns and moved
 * between slots by hand.
 *
 * The container is created once and never replaced: React re-creates a portal
 * whose `containerInfo` changes, which would remount the editor and undo the
 * whole point. Moving the container with `Node.append` keeps the ProseMirror
 * view, the edit session, the collaboration room and the chat overlay alive —
 * Folio holds no iframe or shadow root and binds its observers to its own
 * refs. The host restores focus, the place on the page and the place in the
 * chat after the move.
 */

import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { createPortal } from "react-dom";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { restoreThreadScroll } from "@/components/ai-suggestions/use-thread-scroll";
import { DocxBrowserEditor } from "@/components/docx/docx-browser-editor";
import { InspectorPdfErrorFallback } from "@/components/inspector/inspector-pdf-error-fallback";
import { useIsOlderVersion } from "@/components/inspector/shown-version";
import { FloatingZoomControls } from "@/components/inspector/zoom-controls";
import {
  CHAT_SURFACE_PRESENCE,
  ChatSurfacePresenceContext,
} from "@/features/chat/chat-surface-presence";

import { DocxEditorActionBarOutlet } from "./docx-editor-action-bar";
import {
  selectDocxEditorClaim,
  selectDocxEditorSlotElement,
  useDocxEditorHostStore,
} from "./docx-editor-host-store";
import {
  DOCX_EDITOR_SLOT,
  isDocxEditorHostClaimed,
} from "./docx-editor-host.logic";
import type { DocxEditorSlotName } from "./docx-editor-host.logic";
import {
  createDocxReadingPlace,
  DocxReadingPlaceContext,
  readDocxPosition,
} from "./docx-reading-position";

/** The docked pane draws its own error surface; the full view keeps the
 *  editor's. Total over the slot vocabulary. */
const ERROR_FALLBACK_BY_SLOT = {
  [DOCX_EDITOR_SLOT.main]: undefined,
  [DOCX_EDITOR_SLOT.inspector]: ({ reset }: { reset: () => void }) => (
    <InspectorPdfErrorFallback onRetry={reset} />
  ),
} as const satisfies Record<
  DocxEditorSlotName,
  ((props: { reset: () => void }) => ReactNode) | undefined
>;

const createHostContainer = () => {
  const container = document.createElement("div");
  container.className = "flex h-full w-full min-w-0 flex-col";
  container.dataset["docxEditorHost"] = "";
  return container;
};

/** The editor of either slot: only the document's current version is edited. */
const CurrentVersionEditor = ({
  canUnlock,
  ...props
}: Omit<ComponentProps<typeof DocxBrowserEditor>, "isOlderVersion">) => {
  const isOlderVersion = useIsOlderVersion(props);
  return (
    <DocxBrowserEditor
      {...props}
      canUnlock={canUnlock && !isOlderVersion}
      isOlderVersion={isOlderVersion}
    />
  );
};

export const HostedDocxEditor = ({ hostKey }: { hostKey: string }) => {
  const claim = useDocxEditorHostStore((s) =>
    selectDocxEditorClaim(s, hostKey),
  );
  const hostActionsRef = useDocxEditorHostStore(
    (s) => s.registry[hostKey]?.hostActionsRef,
  );
  const presence = useDocxEditorHostStore((s) =>
    isDocxEditorHostClaimed(s.registry[hostKey])
      ? CHAT_SURFACE_PRESENCE.shown
      : CHAT_SURFACE_PRESENCE.released,
  );
  const slot = claim?.slot;
  const target = useDocxEditorHostStore((s) =>
    selectDocxEditorSlotElement(s, hostKey, slot),
  );
  const setAttachedSlot = useDocxEditorHostStore((s) => s.setAttachedSlot);
  const [container] = useState(createHostContainer);

  const [place] = useState(() => createDocxReadingPlace(container));
  const remember = useLatestCallback((top: number) => {
    const position = readDocxPosition(container);
    if (position !== undefined) {
      place.remember(position);
      claim?.bindings.onScrollTopChange?.(position);
    } else if (
      container.isConnected &&
      !container.querySelector("[data-folio-scroll]")
    ) {
      claim?.bindings.onScrollTopChange?.(top);
    }
  });

  // The claim is read against the mounted slots, so `target` is null only while
  // no slot holds an element at all: the frame before the first slot registers
  // one, and the grace window. The instance then stays in its container.
  useExternalSyncEffect(() => {
    if (target === null || slot === undefined) {
      return undefined;
    }
    const current = selectDocxEditorClaim(
      useDocxEditorHostStore.getState(),
      hostKey,
    );
    const live = place.beforeMove();
    if (container.parentElement !== target) {
      moveHostedEditor(container, target);
    }
    setAttachedSlot(hostKey, slot);
    if (!current) {
      return undefined;
    }
    return place.attach(
      current.document.fileFieldId,
      live ??
        (current.slot === DOCX_EDITOR_SLOT.inspector
          ? current.initialPosition
          : undefined),
      (current.scaleOffset ?? 0) === 0,
      current.bindings.onScrollTopChange,
    );
  }, [container, hostKey, place, setAttachedSlot, slot, target]);

  if (claim === null || !hostActionsRef) {
    return null;
  }

  const { bindings, document: file } = claim;

  return createPortal(
    <ChatSurfacePresenceContext value={presence}>
      <DocxReadingPlaceContext value={place}>
        <CurrentVersionEditor
          actionBarControls={
            claim.slot === DOCX_EDITOR_SLOT.main ? (
              <DocxEditorActionBarOutlet hostKey={hostKey} />
            ) : undefined
          }
          hostActionsRef={hostActionsRef}
          zoomOverlay={
            bindings.onResetZoom && bindings.onZoom ? (
              <FloatingZoomControls
                level={1 + (claim.scaleOffset ?? 0)}
                onReset={bindings.onResetZoom}
                onZoom={bindings.onZoom}
              />
            ) : null
          }
          actionsKey={bindings.actionsKey}
          actionsMapRef={bindings.actionsMapRef}
          actionsRef={bindings.actionsRef}
          canUnlock={claim.canUnlock}
          entityId={file.entityId}
          errorFallback={ERROR_FALLBACK_BY_SLOT[claim.slot]}
          fieldId={file.fileFieldId}
          isEditing={claim.isEditing}
          onClose={bindings.onClose}
          onCompatibilityChange={bindings.onCompatibilityChange}
          onError={bindings.onError}
          onSaved={bindings.onSaved}
          onScrollTopChange={remember}
          onUnlockedChange={bindings.onUnlockedChange}
          propertyId={file.propertyId}
          onWheelZoom={bindings.onWheelZoom}
          scaleOffset={claim.scaleOffset}
          showActionBar={claim.slot === DOCX_EDITOR_SLOT.main}
          surface={claim.surface}
          workspaceId={file.workspaceId}
        />
      </DocxReadingPlaceContext>
    </ChatSurfacePresenceContext>,
    container,
  );
};

/** ProseMirror restores the selection when focus returns to its view. */
const moveHostedEditor = (container: HTMLElement, target: HTMLElement) => {
  const focused = document.activeElement;
  const refocus =
    focused instanceof HTMLElement && container.contains(focused)
      ? focused
      : null;

  target.append(container);

  restoreThreadScroll(container);
  refocus?.focus({ preventScroll: true });
};
