/**
 * Texts that name neither the action nor the cause. The sentence about a lost
 * connection takes their place. Calls that still pass one as a notice's title
 * are counted per file by the `generic-failure-titles` ratchet: new calls say
 * what could not be done.
 */
// oxlint-disable-next-line require-contract-domains/require-contract-domains -- Keys of the web app's own messages; the API neither sends nor accepts them.
export const GENERIC_FAILURE_TEXT_KEYS = [
  "common.somethingWentWrong",
  "common.unexpectedError",
  "errors.actionFailed",
] as const;
