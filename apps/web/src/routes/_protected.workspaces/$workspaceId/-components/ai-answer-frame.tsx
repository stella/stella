import { useRef, useState } from "react";
import type { MouseEvent, PropsWithChildren } from "react";

import {
  PreviewCard,
  PreviewCardPrimitive,
  PreviewCardTrigger,
} from "@stll/ui/preview-card";
import { cn } from "@stll/ui/utils";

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
}>;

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
  property,
}: AiAnswerFrameProps) => {
  // The card itself mounts beside the trigger, so an answer without one pays
  // for no popup.
  const [handle] = useState(() => PreviewCardPrimitive.createHandle());
  // The card the pointer opened. It closes when the answer shows another one
  // or none, and the next press or leave forgets it, so a card that returns
  // never covers an editor opened meanwhile.
  const [openCard, setOpenCard] = useState<AnswerCard["type"] | null>(null);
  // A press on the cell (to edit it) dismisses the source until the pointer
  // leaves, also when the source loads after the press.
  const pressedRef = useRef(false);

  return (
    <>
      <PreviewCardTrigger
        closeDelay={100}
        delay={650}
        handle={handle}
        onClick={onClick}
        onPointerDown={() => {
          pressedRef.current = true;
          if (card.type !== "override") {
            setOpenCard(null);
          }
        }}
        onPointerLeave={() => {
          pressedRef.current = false;
          if (openCard !== card.type) {
            setOpenCard(null);
          }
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
        {children}
        {card.type === "override" && <CellOverrideMark />}
      </PreviewCardTrigger>
      {card.type !== "none" && (
        <PreviewCard
          handle={handle}
          onOpenChange={(next) => {
            if (!next || card.type !== "source" || !pressedRef.current) {
              setOpenCard(next ? card.type : null);
            }
          }}
          open={openCard === card.type}
        >
          {card.type === "source" ? (
            <AICellSourcePopup
              cellMetadata={card.cellMetadata}
              entity={entity}
              justification={card.justification}
              onOpen={card.onOpen}
            />
          ) : (
            <CellOverridePopup
              entity={entity}
              metadata={card.metadata}
              override={card.override}
              property={property}
            />
          )}
        </PreviewCard>
      )}
    </>
  );
};
