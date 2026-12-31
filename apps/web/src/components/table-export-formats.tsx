import type { ComponentType } from "react";

import { useTranslations } from "use-intl";

import { Loader } from "@stll/ui/loader";

import { CsvIcon, XlsxIcon } from "@/components/document-icon";

export const SPREADSHEET_EXPORT_FORMATS = [
  {
    format: "csv",
    name: "CSV",
    icon: CsvIcon,
    labelKey: "workspaces.views.exportCsv",
  },
  {
    format: "xlsx",
    name: "Excel (.xlsx)",
    icon: XlsxIcon,
    labelKey: "workspaces.views.exportXlsx",
  },
] as const;

type ExportFormatIconProps = {
  Icon: ComponentType<{ className?: string }>;
  pending: boolean;
};

// The file-type icons carry their own colours, so `opacity-100` opts them out
// of the menu's default icon dimming. The spinner is the only signal that an
// export is running, so it is labelled rather than left aria-hidden.
export const ExportFormatIcon = ({ Icon, pending }: ExportFormatIconProps) => {
  const t = useTranslations();

  if (pending) {
    return (
      <Loader
        className="size-4.5 sm:size-4"
        label={t("common.loading")}
        size="sm"
      />
    );
  }

  return <Icon className="size-4.5 opacity-100 sm:size-4" />;
};
