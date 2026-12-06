export const PUBLISHER_REFUSAL_UNTIL = "reconciliationPublisherRefusedUntil";

export const publisherRefusalHoldUntil = (
  config: Record<string, unknown> | null | undefined,
  nowMs: number,
): number | undefined => {
  const until = config?.[PUBLISHER_REFUSAL_UNTIL];
  return typeof until === "number" && until > nowMs ? until : undefined;
};
