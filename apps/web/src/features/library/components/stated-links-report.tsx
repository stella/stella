import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { LibraryCitationResolutionReason } from "@stll/api-contract/library";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { StatedLinkFile } from "@/features/library/stated-link-file";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";

const REASON_LABELS = {
  act_not_held: "internalLibrary.statedLinkActNotHeld",
  no_text_on_date: "internalLibrary.statedLinkNoTextOnDate",
  provision_not_found: "internalLibrary.statedLinkProvisionNotFound",
  decision_not_held: "internalLibrary.statedLinkDecisionNotHeld",
  address_not_understood: "internalLibrary.statedLinkAddressNotUnderstood",
  reference_not_found: "internalLibrary.statedLinkReferenceNotFound",
  not_checked: "internalLibrary.statedLinkNotChecked",
} as const satisfies Record<LibraryCitationResolutionReason, TranslationKey>;

const problemMessage = (field: string) => {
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
            <ScrollArea className="max-h-44">
              <ul className="flex flex-col gap-1">
                {report.unconfirmed.map((link, index) => (
                  <li
                    className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 sm:grid-cols-[auto_minmax(0,1fr)_auto]"
                    key={`${filename}:${String(link.line)}:${String(index)}`}
                  >
                    <span className="text-muted-foreground tabular-nums">
                      {t("internalLibrary.statedLinkLine", {
                        line: format.number(link.line),
                      })}
                    </span>
                    {/* The book's words keep their own direction and still start
                        at the line number. */}
                    <span className="flex min-w-0">
                      <TruncatedText>{link.text}</TruncatedText>
                    </span>
                    {/* On a phone the reason goes under the text, which is what
                        the person looks for in the book. */}
                    <span className="text-muted-foreground max-sm:col-start-2">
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
      <Heading level={3} variant="note">
        {t("internalLibrary.statedLinksHeading")}
      </Heading>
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
