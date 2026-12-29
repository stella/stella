import { lazy, Suspense } from "react";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { XIcon } from "@stll/ui/icons";

import { installDevPerfBudget } from "@/lib/dev-perf-budget";
import { useDevStore } from "@/lib/dev-store";

const ScreenModelPanel = lazy(
  async () => await import("@/components/dev/screen-model-panel"),
);

const DevRoot = () => {
  useMountEffect(() => installDevPerfBudget());
  const screenModelPanel = useDevStore((s) => s.screenModelPanel);
  const setScreenModelPanel = useDevStore((s) => s.setScreenModelPanel);

  return screenModelPanel ? (
    <Suspense fallback={null}>
      <aside
        aria-label="Screen model"
        className="bg-background fixed end-0 bottom-0 z-50 flex h-72 w-96 max-w-full flex-col border-s border-t"
        data-dev-chrome
      >
        <Button
          aria-label="Close screen model"
          className="self-end"
          onClick={() => setScreenModelPanel(false)}
          size="icon-sm"
          variant="ghost"
        >
          <XIcon />
        </Button>
        <div className="min-h-0 flex-1">
          <ScreenModelPanel />
        </div>
      </aside>
    </Suspense>
  ) : null;
};

export default DevRoot;
