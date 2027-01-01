import { useState } from "react";

import { useTranslations } from "use-intl";

import { HashIcon } from "@stll/ui/icons";
import { ToolbarIconAction } from "@stll/ui/toolbar-icon-action";

import { framePart } from "@/components/frame-part";

import type { PdfBundleSource } from "./pdf-bundle-dialog";

export const BundleDialog = framePart(
  async () => {
    const { PdfBundleDialog } =
      await import("@/components/pdf/bundle/pdf-bundle-dialog");
    return { default: PdfBundleDialog };
  },
  { surface: "dialog" },
);

type PdfBatesButtonProps = Pick<
  PdfBundleSource,
  "workspaceId" | "entityId" | "fieldId" | "fileName"
>;

export const PdfBatesButton = (props: PdfBatesButtonProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  return (
    <>
      <ToolbarIconAction
        density="toolbar"
        icon={<HashIcon />}
        label={t("workspaces.pdf.bundle.addBatesNumbers")}
        onClick={() => setOpen(true)}
      />
      {open && (
        <BundleDialog
          mode="bates"
          open
          onOpenChange={setOpen}
          sources={[props]}
        />
      )}
    </>
  );
};
