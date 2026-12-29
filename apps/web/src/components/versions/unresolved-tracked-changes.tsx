import { useTranslations } from "use-intl";

import type { UnresolvedTrackedChangeCounts } from "./unresolved-tracked-changes.logic";

type UnresolvedTrackedChangesProps = {
  className?: string | undefined;
  counts: UnresolvedTrackedChangeCounts;
};

/**
 * Says how many tracked changes of each compared version are still in its
 * text; nothing when every one was accepted or rejected.
 */
export const UnresolvedTrackedChanges = ({
  className,
  counts,
}: UnresolvedTrackedChangesProps) => {
  const t = useTranslations();
  if (!counts) {
    return null;
  }
  return (
    <>
      {counts.base > 0 && (
        <p className={className}>
          {t("fileDetail.compareUnresolvedBase", { count: counts.base })}
        </p>
      )}
      {counts.target > 0 && (
        <p className={className}>
          {t("fileDetail.compareUnresolvedTarget", { count: counts.target })}
        </p>
      )}
    </>
  );
};
