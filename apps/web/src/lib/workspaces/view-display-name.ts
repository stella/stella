import { useTranslations } from "use-intl";

import type { TranslationKey } from "@/i18n/types";
import type { ViewLayoutType } from "@/lib/api-contract";
import type { WorkspaceView } from "@/lib/types";

export const VIEW_LAYOUT_LABEL_KEYS = {
  overview: "workspaces.views.layouts.overview",
  table: "workspaces.views.layouts.table",
  filesystem: "workspaces.views.layouts.list",
  kanban: "workspaces.views.layouts.kanban",
  calendar: "workspaces.views.layouts.calendar",
  timeline: "workspaces.views.layouts.timeline",
  avt: "workspaces.views.layouts.avt",
  correspondence: "correspondence.title",
} as const satisfies Record<ViewLayoutType, TranslationKey>;

/** The switcher keeps the raw name for mutations and resolves this for display. */
export const useViewNamePlaceholder = () => {
  const t = useTranslations();
  return ({ name, layout }: Pick<WorkspaceView, "name" | "layout">) =>
    name === "" ? t(VIEW_LAYOUT_LABEL_KEYS[layout.type]) : undefined;
};
