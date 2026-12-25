import type { BrowserErrorCollector } from "./test";

/**
 * The organization has not turned SharePoint on. The page asks for the
 * connection to know whether to offer it, and the API refuses that read. Once
 * the API answers it with the state `disabled` instead, this expectation fails
 * and goes, together with its calls.
 */
export const expectSharepointOff = (
  browserErrors: Pick<BrowserErrorCollector, "expectCaptured">,
) => {
  browserErrors.expectCaptured(
    /status of 403 \(Forbidden\).*\/v1\/sharepoint\/connection(?![/\w])/u,
  );
};
