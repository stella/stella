import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { GlobeIcon } from "@stll/ui/icons";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";
import { ItemRow, RowsSection } from "@stll/ui/rows";

import { useBrowserExtensionStoreUrl } from "@/features/chat/browser-control/use-browser-extension-store-url";

/** The store listing row; absent where the released extension never connects. */
export const BrowserExtensionGroup = () => {
  const t = useTranslations();
  const href = sanitizeHref(useBrowserExtensionStoreUrl());
  if (href === undefined) {
    return null;
  }

  return (
    <RowsSection>
      <ItemRow
        media={{ type: "icon", icon: GlobeIcon }}
        title={t("settings.connections.browserExtensionTitle")}
        description={t("settings.connections.browserExtensionDescription")}
        actions={[
          {
            kind: "link",
            href,
            external: true,
            icon: LeavesAppMark,
            label: t("common.addToChrome"),
          },
        ]}
      />
    </RowsSection>
  );
};
