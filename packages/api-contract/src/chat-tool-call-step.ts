// The model response (the step) a tool call came from, as its metadata
// records it. Pure, with no app environment behind it, so the page and the
// scripts that read chat messages can import it.

/**
 * The metadata key naming the step a tool call came from. Stored with the
 * call, so the step a call belongs to stays readable where nothing else in
 * the message separates two steps: two calls in a row, the first denied, the
 * second asked for by the next response with no text between them.
 */
export const TOOL_CALL_STEP_METADATA_KEY = "stellaStepId";

/** The step a tool call's metadata names, if it names one. Calls stored
 *  before steps were recorded name none. */
export const toolCallStepOf = (metadata: unknown): string | undefined => {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    !(TOOL_CALL_STEP_METADATA_KEY in metadata)
  ) {
    return undefined;
  }
  const step = metadata[TOOL_CALL_STEP_METADATA_KEY];
  return typeof step === "string" ? step : undefined;
};
