type CopyState = {
  sessionId: string;
  propertyId: string;
  revision: number;
};

export type CopyDecision =
  | { reason: "deleted"; revision: number }
  | (CopyState & { reason: "checkpointed"; noop: boolean });

/** A person decides about one displayed revision. Only a fresh write from
 * the same editor and column can supersede an earlier kept state. */
export const canEndCopy = (held: CopyState, event: CopyDecision): boolean =>
  event.reason === "deleted"
    ? event.revision === held.revision
    : !event.noop &&
      event.sessionId === held.sessionId &&
      event.propertyId === held.propertyId &&
      event.revision >= held.revision;

/** A held revision stays attached to the document, even at capacity. */
export const copyWriteDecision = ({
  revision,
  current,
  held,
  atCapacity,
}: {
  revision: number;
  current: number | undefined;
  held: boolean;
  atCapacity: boolean;
}) => {
  if (current === undefined) {
    return atCapacity && !held ? "full" : "insert";
  }
  if (revision <= current) {
    return "replay";
  }
  return held ? "preserve" : "replace";
};
