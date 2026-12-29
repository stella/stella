import { lazy, Suspense } from "react";

import { useMountEffect } from "@stll/ui/effects";

import { installDevPerfBudget } from "@/lib/dev-perf-budget";
import { useDevStore } from "@/lib/dev-store";

const ScreenModelPanel = lazy(
  async () => await import("@/components/dev/screen-model-panel"),
);

const DevRoot = () => {
  useMountEffect(() => installDevPerfBudget());
  const screenModelPanel = useDevStore((s) => s.screenModelPanel);

  return screenModelPanel ? (
    <Suspense fallback={null}>
      <aside
        className="bg-background fixed inset-x-0 bottom-0 z-50 h-72 border-t"
        data-dev-chrome
      >
        <ScreenModelPanel />
      </aside>
    </Suspense>
  ) : null;
};

export default DevRoot;
