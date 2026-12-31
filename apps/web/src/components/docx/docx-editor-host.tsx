/**
 * The two slots a hosted DOCX editor can be shown in, and the gate that keeps
 * the live instances above both of them.
 *
 * A mount site renders `DocxEditorSlot` — an empty target div and a loading
 * shell — instead of the editor itself. `DocxEditorHost`, mounted once in the
 * protected shell above both the route outlet and the inspector, owns the
 * editor and moves its DOM node into whichever slot currently claims it. The
 * pane swap then costs a `Node.append`, not a refetch, a reparse, a relayout
 * and a dropped edit session.
 */

import { useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { useTranslations } from "use-intl";
import { useShallow } from "zustand/shallow";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { OVERLAY_LAYER_CLASS_NAMES } from "@stll/ui/overlay-layer";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import type { DocxReadingPosition } from "@/components/docx/docx-reading-position";
import { FramePart } from "@/components/frame-part";
import { detached } from "@/lib/detached";

import { useDocxDocumentStatusStore } from "./docx-document-status-store";
import {
  nextDocxEditorSlotSequence,
  retryDocxEditorRelease,
  selectDocxEditorClaim,
  selectDocxEditorHostKeys,
  selectDocxEditorSlotElement,
  useDocxEditorHostStore,
} from "./docx-editor-host-store";
import { DOCX_EDITOR_SLOT, docxEditorHostKey } from "./docx-editor-host.logic";
import type {
  DocxEditorClaim,
  DocxEditorDocument,
  DocxEditorSlotBindings,
} from "./docx-editor-host.logic";

// The editor graph (Folio, prosemirror-tables, yjs, utif2, …) stays out of the
// eager preload: the host is only reached once a slot has claimed a document.
const loadEditor = async () => {
  const m = await import("./docx-editor-host-instance");
  return { default: m.HostedDocxEditor };
};

// Keep the notice in the claiming slot even when the reader moves between panes.
const EditorLoadFailure = ({
  hostKey,
  children,
}: {
  hostKey: string;
  children: ReactNode;
}) => {
  const slot = useDocxEditorHostStore(
    (state) => selectDocxEditorClaim(state, hostKey)?.slot,
  );
  const target = useDocxEditorHostStore((state) =>
    selectDocxEditorSlotElement(state, hostKey, slot),
  );
  const setAttachedSlot = useDocxEditorHostStore(
    (state) => state.setAttachedSlot,
  );
  useExternalSyncEffect(() => {
    if (!target || !slot) {
      return undefined;
    }
    setAttachedSlot(hostKey, slot);
    return () => setAttachedSlot(hostKey, null);
  }, [hostKey, setAttachedSlot, slot, target]);
  return target ? createPortal(children, target) : null;
};

/**
 * Mounted once, above both places a document can be read. Renders nothing
 * until a slot claims a document, so a page that shows no DOCX never pulls the
 * editor chunk.
 */
export const DocxEditorHost = ({
  load = loadEditor,
}: {
  load?: typeof loadEditor;
}) => {
  const t = useTranslations();
  const failedKey = useDocxEditorHostStore((state) =>
    Object.keys(state.registry).find(
      (key) => state.registry[key]?.releasedAt === "failed",
    ),
  );
  const isReleaseFinishing = useDocxEditorHostStore((state) =>
    Object.values(state.registry).some(
      ({ releasedAt }) => releasedAt === "finishing",
    ),
  );
  const isPhone = useIsMobile();
  const isEditFinishing = useDocxDocumentStatusStore((state) =>
    Object.values(state.reports).some(({ status }) => status === "finishing"),
  );
  // No header says it: the document is off the page, or a phone's menu, which
  // stays open until the next page is there, covers the header.
  const saysFinishing = isReleaseFinishing || (isPhone && isEditFinishing);
  const hostKeys = useDocxEditorHostStore(useShallow(selectDocxEditorHostKeys));

  if (hostKeys.length === 0) {
    return null;
  }

  return (
    <>
      {failedKey && (
        <div
          role="alert"
          className={cn(
            OVERLAY_LAYER_CLASS_NAMES.popup,
            "bg-background fixed end-4 bottom-4 flex items-center gap-3 rounded-lg border p-3 text-sm shadow-md",
          )}
        >
          {t("folio.saveCheckpointFailedTitle")}
          <Button
            size="sm"
            onClick={() =>
              detached(
                retryDocxEditorRelease(failedKey),
                "docx-editor-host.retry",
              )
            }
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {/* Most finishes are over before it shows. */}
      {saysFinishing && !failedKey && (
        <div
          role="status"
          className={cn(
            OVERLAY_LAYER_CLASS_NAMES.popup,
            "bg-background text-muted-foreground animate-in fade-in-0 fill-mode-backwards animation-delay-500 animation-duration-150 fixed end-4 bottom-4 rounded-lg border p-3 text-sm shadow-md",
          )}
        >
          {t("folio.savingDocument")}
        </div>
      )}
      {hostKeys.map((hostKey) => (
        <FramePart
          key={hostKey}
          load={load}
          props={{ hostKey }}
          place={{
            wrap: (notice) => (
              <EditorLoadFailure hostKey={hostKey}>{notice}</EditorLoadFailure>
            ),
          }}
        />
      ))}
    </>
  );
};

type DocxEditorSlotCommonProps = {
  /** Referentially stable for the slot's lifetime: wrap callbacks in
   *  `useLatestCallback` and pass refs the site already owns. */
  bindings: DocxEditorSlotBindings;
  canUnlock: boolean;
  className?: string | undefined;
  document: DocxEditorDocument;
  /** Drawn until the editor's DOM has actually landed in this slot. */
  fallback: ReactNode;
  isEditing: boolean;
  scaleOffset?: number | undefined;
};

export type DocxEditorSlotProps = DocxEditorSlotCommonProps &
  (
    | { slot: typeof DOCX_EDITOR_SLOT.main }
    | {
        slot: typeof DOCX_EDITOR_SLOT.inspector;
        initialPosition: DocxReadingPosition | undefined;
      }
  );

/**
 * Where a document is read. The host key is the instance's identity, so a
 * field-id replacement (a new version) is a new slot, while a pane swap is the
 * same one changing hands.
 */
export const DocxEditorSlot = (props: DocxEditorSlotProps) => {
  const hostKey = docxEditorHostKey(props.document);

  return <DocxEditorSlotInstance {...props} hostKey={hostKey} key={hostKey} />;
};

const DocxEditorSlotInstance = ({
  hostKey,
  ...props
}: DocxEditorSlotProps & { hostKey: string }) => {
  const {
    bindings,
    canUnlock,
    className,
    document,
    fallback,
    isEditing,
    slot,
  } = props;
  const scaleOffset = props.scaleOffset;
  const initialPosition =
    props.slot === DOCX_EDITOR_SLOT.inspector ? props.initialPosition : null;
  const [sequence] = useState(nextDocxEditorSlotSequence);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const claimSlot = useDocxEditorHostStore((s) => s.claimSlot);
  const releaseSlot = useDocxEditorHostStore((s) => s.releaseSlot);
  const setSlotElement = useDocxEditorHostStore((s) => s.setSlotElement);
  const attachedSlot = useDocxEditorHostStore((s) => s.attachedSlots[hostKey]);

  // Constructed per branch rather than spread over a previous claim, so the
  // inspector's scroll position cannot leak into the full view's claim.
  // Keyed by the document's fields, not its identity: a caller that builds
  // the document inline must not rewrite the claim on every render.
  const { entityId, fileFieldId, propertyId, workspaceId } = document;
  const claim: DocxEditorClaim = (() => {
    const base = {
      bindings,
      canUnlock,
      document: { entityId, fileFieldId, propertyId, workspaceId },
      isEditing,
      scaleOffset,
      sequence,
    };
    return slot === DOCX_EDITOR_SLOT.inspector
      ? {
          ...base,
          initialPosition: initialPosition ?? undefined,
          slot: DOCX_EDITOR_SLOT.inspector,
          surface: "inspector",
        }
      : { ...base, slot: DOCX_EDITOR_SLOT.main, surface: "fullView" };
  })();

  useExternalSyncEffect(() => {
    claimSlot(hostKey, claim);
  }, [claim, claimSlot, hostKey]);

  useExternalSyncEffect(() => {
    setSlotElement({ element: target, hostKey, slot });
    return () =>
      setSlotElement({ element: null, hostKey, released: target, slot });
  }, [hostKey, setSlotElement, slot, target]);

  // Mount-scoped on purpose: the component is keyed by `hostKey`, so one
  // lifetime is one document, and the release always names what it claimed.
  useMountEffect(() => () => {
    releaseSlot({ hostKey, sequence, slot });
  });

  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}>
      {attachedSlot === slot ? null : fallback}
      <div className="contents" ref={setTarget} />
    </div>
  );
};
