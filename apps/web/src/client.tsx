import { listenForBrowserExtensionAnnouncement } from "@/features/chat/browser-control/browser-extension-announcement";
import { getAnalytics } from "@/lib/analytics/provider";
import { bootClientRuntime } from "@/lib/analytics/web-hang/client-bootstrap";
import { bootStopped } from "@/lib/browser-support/browser-update";
import { installPreloadErrorRecovery } from "@/lib/preload-error-recovery";
import { runZodWithoutEval } from "@/security/zod-jitless";

// The extension announces itself once, usually before the runtime loads.
listenForBrowserExtensionAnnouncement();
// Before any lazily loaded module builds a zod schema.
runZodWithoutEval();
// The runtime chunk can fail before any of its modules evaluate.
installPreloadErrorRecovery();
// A browser the boot gate stopped (below the floor) starts nothing; a public
// page keeps its server content.
if (!bootStopped()) {
  bootClientRuntime({
    // Start detection before stores restore layout; load the runtime even if detection fails.
    loadRuntime: async () => import("@/client-runtime"),
    // Not reportError: that dispatches a window error event, which the boot
    // gate's watchdog would count against a start that is going fine. The
    // detector is telemetry; the app runs without it.
    captureDetectorError: (error) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "web-hang:detector-start",
        scope: { type: "handler", handlerId: "web-hang:detector-start" },
      });
    },
  }).catch((error: unknown) => {
    reportError(error);
  });
}
