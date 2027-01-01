import { useRef, useState } from "react";
import type { MouseEvent, PropsWithChildren } from "react";

import { useMountEffect } from "@stll/ui/effects";
import {
  PreviewCard,
  PreviewCardPrimitive,
  PreviewCardTrigger,
} from "@stll/ui/preview-card";
import { cn } from "@stll/ui/utils";

import { FieldEditorOpenChange } from "@/components/workspaces/editable-field";
import type { WorkspaceEntity, WorkspaceProperty } from "@/lib/types";
import { AICellSourcePopup } from "@/routes/_protected.workspaces/$workspaceId/-components/ai-cell-source-card";
import type { AICellSource } from "@/routes/_protected.workspaces/$workspaceId/-components/ai-cell-source-card";
import {
  CellOverrideMark,
  CellOverridePopup,
} from "@/routes/_protected.workspaces/$workspaceId/-components/cell-override-card";
import type { CellOverrideDetails } from "@/routes/_protected.workspaces/$workspaceId/-components/cell-override-card";

export type AnswerCard =
  | { type: "none" }
  | ({ type: "source"; onOpen: () => void } & AICellSource)
  | ({ type: "override" } & CellOverrideDetails);

type AiAnswerFrameProps = PropsWithChildren<{
  card: AnswerCard;
  entity: WorkspaceEntity;
  property: WorkspaceProperty;
  onClick: (event: MouseEvent) => void;
  /** Whether the cell is open over the rows below it. */
  open: boolean;
}>;

const CARD_OPEN_DELAY_MS = 650;

/**
 * Opens a card that arrives under a resting pointer: the pointer entered while
 * there was no card to open, and does not enter again.
 */
const OpenUnderPointer = ({ onOpen }: { onOpen: () => void }) => {
  useMountEffect(() => {
    const timer = setTimeout(onOpen, CARD_OPEN_DELAY_MS);
    return () => clearTimeout(timer);
  });
  return null;
};

/**
 * The element an AI answer sits in, and the card shown while it is hovered.
 * An answer's source loads after the answer, and a live update can take it
 * away again, so every card shares one element tree: the answer below keeps
 * its place, and an editor open in it keeps its draft.
 */
export const AiAnswerFrame = ({
  card,
  children,
  entity,
  onClick,
  open,
  property,
}: AiAnswerFrameProps) => {
  // The card itself mounts beside the trigger, so an answer without one pays
  // for no popup.
  const [handle] = useState(() => PreviewCardPrimitive.createHandle());
  // An editor takes the focus, which would open a card over it. So an answer
  // in use has none; a number, a date and a choice are edited without opening
  // their cell.
  const [editing, setEditing] = useState(false);
  const shown = open || editing ? null : card;
  /** The trigger's id while a mouse rests on it and has not pressed. */
  const [restingOn, setRestingOn] = useState<string | null>(null);
  // A press that opens nothing (the row's menu, a drag, the lock) dismisses the
  // source until the pointer leaves, also when the source loads after it.
  const pressedRef = useRef(false);

  return (
    <>
      <PreviewCardTrigger
        closeDelay={100}
        delay={CARD_OPEN_DELAY_MS}
        handle={handle}
        onClick={onClick}
        onPointerDown={() => {
          pressedRef.current = true;
          setRestingOn(null);
          if (shown?.type === "source") {
            handle.close();
          }
        }}
        onPointerEnter={({ currentTarget, pointerType }) => {
          if (pointerType === "mouse") {
            setRestingOn(currentTarget.id);
          }
        }}
        onPointerLeave={() => {
          pressedRef.current = false;
          setRestingOn(null);
        }}
        render={
          <div
            className={cn(
              "min-w-0 text-start",
              card.type === "source" ? "peer/source flex-1" : "w-full",
              // The mark is absent while its feature is off.
              "has-[>[data-override-mark]]:relative",
            )}
          />
        }
      >
        <FieldEditorOpenChange value={setEditing}>
          {children}
        </FieldEditorOpenChange>
        {card.type === "override" && <CellOverrideMark />}
      </PreviewCardTrigger>
      {shown !== null && shown.type !== "none" && (
        <PreviewCard
          // Whether it is open goes away with the card: one that returns starts
          // closed, so it never covers an editor opened meanwhile.
          key={shown.type}
          handle={handle}
          onOpenChange={(next, details) => {
            if (next && shown.type === "source" && pressedRef.current) {
              details.cancel();
            }
          }}
        >
          {restingOn !== null && (
            <OpenUnderPointer
              onOpen={() => {
                if (!handle.isOpen) {
                  handle.open(restingOn);
                }
              }}
            />
          )}
          {shown.type === "source" ? (
            <AICellSourcePopup
              cellMetadata={shown.cellMetadata}
              entity={entity}
              justification={shown.justification}
              onOpen={shown.onOpen}
            />
          ) : (
            <CellOverridePopup
              entity={entity}
              metadata={shown.metadata}
              override={shown.override}
              property={property}
            />
          )}
        </PreviewCard>
      )}
    </>
  );
};
