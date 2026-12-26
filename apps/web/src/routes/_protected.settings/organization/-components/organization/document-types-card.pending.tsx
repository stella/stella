import type { ComponentProps, ReactNode } from "react";

import { ButtonFace, InputFace } from "@stll/ui/control-face";
import { EllipsisIcon, GripVerticalIcon } from "@stll/ui/icons";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";

const ROW_KEYS = ["first", "second", "third"];

/** The types on one surface, the field that adds one as its last row. */
export function DocumentTypesCardShell({
  addForm,
  children,
}: {
  addForm: ReactNode;
  /** `DocumentTypeRowFace`s. */
  children: ReactNode;
}) {
  return (
    <SettingsSection
      description={
        <PendingText
          barClassName="w-96 max-w-full"
          id="settings.organization.documentTypes.description"
        />
      }
    >
      {children}
      <SettingsPanel>{addForm}</SettingsPanel>
    </SettingsSection>
  );
}

export function DocumentTypeRowFace({
  className,
  dropTarget = false,
  ...props
}: ComponentProps<"li"> & { dropTarget?: boolean }) {
  return (
    <li
      className={cn(
        "bg-card flex min-h-12 items-center gap-2 px-2 py-1.5",
        dropTarget && "ring-primary ring-2 ring-inset",
        className,
      )}
      {...props}
    />
  );
}

export function DocumentTypesCardPending() {
  return (
    <DocumentTypesCardShell
      addForm={
        <InputFace>
          <PendingText
            barClassName="w-32"
            id="settings.organization.documentTypes.addPlaceholder"
          />
        </InputFace>
      }
    >
      {ROW_KEYS.map((key) => (
        <DocumentTypeRowFace aria-hidden="true" key={key}>
          <ButtonFace size="icon-xs" variant="ghost">
            <GripVerticalIcon />
          </ButtonFace>
          <span className="flex h-8 flex-1 items-center px-3">
            <InlineSkeleton className="h-3.5 w-32" />
          </span>
          <ButtonFace size="icon-xs" variant="ghost">
            <EllipsisIcon />
          </ButtonFace>
        </DocumentTypeRowFace>
      ))}
    </DocumentTypesCardShell>
  );
}
