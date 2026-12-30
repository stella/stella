declare const consecutiveIdentityFailures: number;
declare const failure: Error;
declare const Result: { err: (error: Error) => { error: Error } };
declare const decision: { identityFailure?: unknown };
declare const check: { exceeded: boolean };
declare const AdapterFetchError: ErrorConstructor;
if (consecutiveIdentityFailures >= 3) {
  // oxlint-disable-next-line no-identity-page-abort/no-identity-page-abort -- fixture: Findok counter
  await Promise.reject(failure);
}
if (check.exceeded) {
  // oxlint-disable-next-line no-identity-page-abort/no-identity-page-abort -- fixture: RIS message
  await Promise.reject(new AdapterFetchError("consecutive detail identity failures"));
}
const buildItem = () => {
  if (decision.identityFailure) {
    // expect-clean: no-identity-page-abort/no-identity-page-abort
    return Result.err(failure);
  }
  return decision;
};
const item = buildItem();
export const listing = "error" in item ? decision : item;
if (decision.identityFailure) {
  // oxlint-disable-next-line no-identity-page-abort/no-identity-page-abort -- fixture: one file cannot reject the page
  throw failure;
} else {
  // expect-clean: no-identity-page-abort/no-identity-page-abort
  throw failure;
}
