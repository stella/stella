import { useLayoutSyncEffect } from "@stll/ui/effects";

import { usePDFStore } from "@/lib/pdf/pdf-context";

export const usePDFControlledScaleOffset = (offset: number) => {
  const setScaleOffset = usePDFStore((state) => state.setScaleOffset);
  useLayoutSyncEffect(() => {
    setScaleOffset(offset);
  }, [offset, setScaleOffset]);
};
