import { getAnalytics } from "@/lib/analytics/provider";
import { ClientTelemetryError } from "@/lib/errors/telemetry";

/** Count a permission the list has no name for, without sending what is
 *  stored for it. */
export const captureUnknownPermission = () => {
  getAnalytics().captureError(
    new ClientTelemetryError({
      area: "standing-permission-rendering",
      message: "[Standing permission rendering] Unknown permission",
    }),
    {
      fingerprintKey: "captureUnknownPermission:ClientTelemetryError",
      scope: { type: "handler", handlerId: "standing-permission.name" },
    },
  );
};
