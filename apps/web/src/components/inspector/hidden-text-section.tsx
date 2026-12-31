import type { Ref } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  MetadataFold,
  type MetadataFoldState,
} from "@/components/inspector/metadata-section";
import { HiddenTextFindingsList } from "@/components/pdf/hidden-text/hidden-text-findings";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import {
  hiddenTextOptions,
  hiddenTextView,
} from "@/lib/workspaces/queries/hidden-text";
import type {
  HiddenTextCheck,
  HiddenTextKey,
} from "@/lib/workspaces/queries/hidden-text";

type NotCheckedReason = Extract<
  HiddenTextCheck,
  { status: "not_checked" }
>["reason"];

/** Why the file was not checked, and what to do about it. */
const NOT_CHECKED_KEYS = {
  encrypted: "workspaces.pdf.hiddenText.notChecked.encrypted",
  too_complex: "workspaces.pdf.hiddenText.notChecked.tooComplex",
  unreadable: "workspaces.pdf.hiddenText.notChecked.unreadable",
  unfinished: "workspaces.pdf.hiddenText.notChecked.unfinished",
} as const satisfies Record<NotCheckedReason, TranslationKey>;

type HiddenTextSectionProps = HiddenTextKey & {
  foldRef?: Ref<HTMLDivElement> | undefined;
  openState: MetadataFoldState;
};

/** What the check for hidden text says about the file the panel describes. */
export const HiddenTextSection = ({
  foldRef,
  openState,
  ...key
}: HiddenTextSectionProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const view = hiddenTextView(useQuery(hiddenTextOptions(key)));
  if (view.type !== "items") {
    // Most files have no such section: a loading line here would only push
    // the sections under it.
    return <SettledQueryViewFeedback view={view} />;
  }
  if (view.items.status === "not_pdf") {
    return null;
  }
  const summaryOf = (
    check: Exclude<HiddenTextCheck, { status: "not_pdf" }>,
  ): string | undefined => {
    switch (check.status) {
      case "found":
        return format.number(check.findings.hiddenTotal);
      case "none_found":
        return undefined;
      // Folded, a file nobody could check must not look like a clean one.
      case "not_checked":
        return t("inspector.metadata.foldNotChecked");
      case "none":
        return t("inspector.metadata.foldNotCheckedYet");
      default:
        check satisfies never;
        return panic("Unhandled hidden text check");
    }
  };
  return (
    <MetadataFold
      openState={openState}
      ref={foldRef}
      summary={summaryOf(view.items)}
      title={t("workspaces.pdf.hiddenText.heading")}
    >
      <div className="px-4 pb-3">
        <CheckResult check={view.items} />
      </div>
    </MetadataFold>
  );
};

const CheckResult = ({
  check,
}: {
  check: Exclude<HiddenTextCheck, { status: "not_pdf" }>;
}) => {
  const t = useTranslations();
  switch (check.status) {
    case "found":
      return <HiddenTextFindingsList findings={check.findings} />;
    case "none_found":
      return <Message>{t("workspaces.pdf.hiddenText.noneFound")}</Message>;
    case "not_checked":
      return <Message>{t(NOT_CHECKED_KEYS[check.reason])}</Message>;
    case "none":
      return <Message>{t("workspaces.pdf.hiddenText.notYetChecked")}</Message>;
    default:
      check satisfies never;
      return panic("Unhandled hidden text check");
  }
};

const Message = ({ children }: { children: string }) => (
  <p className="text-muted-foreground text-sm">{children}</p>
);
