declare const identityFailures: number;
declare const failure: Error;
declare const result: { err: (error: Error) => unknown };
declare const decision: { identityFailure?: unknown };
if (identityFailures >= 3) {
  // oxlint-disable-next-line no-identity-page-abort/no-identity-page-abort -- fixture: a counter cannot reject the page
  result.err(failure);
}
if (decision.identityFailure) {
  // oxlint-disable-next-line no-identity-page-abort/no-identity-page-abort -- fixture: one file cannot reject the page
  throw failure;
}
// expect-clean: no-identity-page-abort/no-identity-page-abort
declare const listingUnavailable:boolean;
if (listingUnavailable) {throw failure;}
