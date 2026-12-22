import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { LibraryCitationResolutionReason } from "@stll/api-contract/library";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";

type UnconfirmedLink = {
  line: number;
  text: string;
  address: string | null;
  reason: LibraryCitationResolutionReason;
};

type FrontMatterProblem = { field: string; line: number };

export type StatedLinkFile = {
  /** The file's place among the files of the import. */
  fileIndex: number;
  filename: string;
  problems: readonly FrontMatterProblem[];
  report:
    | {
        type: "checked";
        stated: number;
        found: number;
        notChecked: number;
        notFound: number;
        unconfirmed: UnconfirmedLink[];
        truncated: boolean;
      }
    | { type: "unreadable"; message: string }
    | { type: "unavailable" };
};

const REASON_LABELS = {
  act_not_held: "internalLibrary.statedLinkActNotHeld",
  no_text_on_date: "internalLibrary.statedLinkNoTextOnDate",
  provision_not_found: "internalLibrary.statedLinkProvisionNotFound",
  decision_not_held: "internalLibrary.statedLinkDecisionNotHeld",
  address_not_understood: "internalLibrary.statedLinkAddressNotUnderstood",
  reference_not_found: "internalLibrary.statedLinkReferenceNotFound",
  not_checked: "internalLibrary.statedLinkNotChecked",
} as const satisfies Record<LibraryCitationResolutionReason, TranslationKey>;

const problemMessage = (field: string): TranslationKey => {
  switch (field) {
    case "block":
      return "internalLibrary.frontMatterBlockUnread";
    case "law-as-of":
      return "internalLibrary.frontMatterLawAsOfUnread";
    case "comments-on":
      return "internalLibrary.frontMatterCommentsOnUnread";
    default:
      return "internalLibrary.frontMatterFieldUnread";
  }
};

type FileReportProps = Pick<StatedLinkFile, "filename" | "report">;

const FileReport = ({ filename, report }: FileReportProps) => {
  const t = useTranslations();
  const format = useFormatter();
  switch (report.type) {
    case "unreadable":
      return <p>{t("internalLibrary.bookUnreadable")}</p>;
    case "unavailable":
      return <p>{t("internalLibrary.statedLinksUnavailable")}</p>;
    case "checked":
      return (
        <>
          <p>
            {t("internalLibrary.statedLinksSummary", {
              stated: format.number(report.stated),
              found: format.number(report.found),
              notFound: format.number(report.notFound),
              notChecked: format.number(report.notChecked),
            })}
          </p>
          {report.unconfirmed.length > 0 ? (
            <ScrollArea className="max-h-40">
              <ul className="flex flex-col gap-1">
                {report.unconfirmed.map((link, index) => (
                  <li
                    className="flex items-baseline gap-2"
                    // oxlint-disable-next-line react/no-array-index-key -- A line can state one link twice, and the list never changes.
                    key={`${filename}:${String(link.line)}:${String(index)}`}
                  >
                    <span className="text-muted-foreground shrink-0">
                      {t("internalLibrary.statedLinkLine", {
                        line: format.number(link.line),
                      })}
                    </span>
                    <TruncatedText className="min-w-0 flex-1">
                      {link.text}
                    </TruncatedText>
                    <span className="text-muted-foreground">
                      {t(REASON_LABELS[link.reason])}
                    </span>
                  </li>
                ))}
              </ul>
            </ScrollArea>
          ) : null}
          {report.truncated ? (
            <p className="text-muted-foreground">
              {t("internalLibrary.statedLinksTruncated", {
                count: format.number(report.unconfirmed.length),
              })}
            </p>
          ) : null}
        </>
      );
    default: {
      report satisfies never;
      return panic("Unhandled stated link report");
    }
  }
};

type StatedLinksReportProps = {
  files: readonly StatedLinkFile[];
  /** `checking` while the files are read again for another edition or day. */
  status: "checked" | "checking";
};

/** Told before the import: which links to the law a book states were found. */
export const StatedLinksReport = ({
  files,
  status,
}: StatedLinksReportProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const telling = files.filter(
    ({ problems, report }) =>
      problems.length > 0 || report.type !== "checked" || report.stated > 0,
  );
  if (telling.length === 0) {
    return null;
  }
  return (
    <section className="flex flex-col gap-2 rounded-md border px-3 py-2 text-xs">
      <h3 className="font-medium">{t("internalLibrary.statedLinksHeading")}</h3>
      {telling.map((file) => (
        <div className="flex flex-col gap-1" key={file.fileIndex}>
          {files.length > 1 ? (
            <TruncatedText className="font-medium">
              {file.filename}
            </TruncatedText>
          ) : null}
          {file.problems.map(({ field, line }) => (
            <p key={`${field}:${String(line)}`}>
              {t(problemMessage(field), {
                field,
                line: format.number(line),
              })}
            </p>
          ))}
          {status === "checking" ? (
            <p className="text-muted-foreground" role="status">
              {t("internalLibrary.statedLinksChecking")}
            </p>
          ) : (
            <FileReport filename={file.filename} report={file.report} />
          )}
        </div>
      ))}
      {telling.some(({ report }) => report.type === "unreadable") ? null : (
        <p className="text-muted-foreground">
          {t("internalLibrary.statedLinksImportHint")}
        </p>
      )}
    </section>
  );
};
