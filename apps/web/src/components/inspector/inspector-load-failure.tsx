import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { PublicTabRail } from "@/components/public-tab-rail";

/** Keep the rail operable even when the panel that normally owns it failed. */
export const InspectorLoadFailure = ({
  children,
  expanded,
  onToggle,
}: {
  children: ReactNode;
  expanded: boolean;
  onToggle: () => void;
}) => {
  const t = useTranslations();
  return (
    <div className="bg-background flex h-full shadow-lg">
      {expanded && <div className="min-w-0 flex-1">{children}</div>}
      <PublicTabRail
        chatAction={{
          label: t("chat.newChat"),
          reason: t("common.partLoadFailed"),
          status: "unavailable",
        }}
        minimized={!expanded}
        onToggle={onToggle}
      />
    </div>
  );
};
