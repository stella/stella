import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";

/**
 * A main-window event subscription that failed or could not be torn down:
 * a fixed code and the rejection's closed reason, nothing it carried.
 */
export const reportMainSubscriptionFailure = (rejection: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
};
