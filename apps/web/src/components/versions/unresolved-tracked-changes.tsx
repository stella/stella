import { useTranslations } from "use-intl";

import type { EntityVersion } from "@/lib/workspaces/queries/entity-versions";

type UnresolvedTrackedChangesProps = {
  className?: string | undefined;
  /** Null for a version that is no comparison, or kept no such count. */
  counts: EntityVersion["unresolvedTrackedChanges"];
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
  if (counts === null) {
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
