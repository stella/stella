import { useTranslations } from "use-intl";

import { DetailBreadcrumb } from "@/components/breadcrumbs/detail-breadcrumb";
import { useLibraryNavStore } from "@/stores/knowledge/library-nav-store";

export const LibraryBreadcrumb = () => {
  const t = useTranslations();
  const open = useLibraryNavStore((s) => s.open);

  return (
    <DetailBreadcrumb
      label={t("internalLibrary.title")}
      open={open}
      to="/knowledge/library"
    />
  );
};
