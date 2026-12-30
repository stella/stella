import { useRef } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { containedHandler } from "@stll/ui/use-contained-handler";

import { useDesktopFileOpen } from "@/components/inspector/use-desktop-file-open";
import {
  DesktopRequiredDialog,
  useDesktopActionGate,
} from "@/features/desktop/desktop-action-gate";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import type { DownloadReport } from "@/lib/files/inspect-word-download";
import type { DownloadQuestion } from "@/lib/files/word-download";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";

import { findingPlaces } from "./word-download-question.logic";

type Findings = Extract<DownloadReport, { status: "checked" }>;
const titleFor = ({ changes, comments, hidden }: Findings) => {
  if (changes.length) {
    if (comments.length) {
      return hidden.length ? "all" : "changesComments";
    }
    return hidden.length ? "changesHidden" : "changes";
  }
  if (comments.length) {
    return hidden.length ? "commentsHidden" : "comments";
  }
  return "hidden";
};

const FindingsHeader = ({
  report,
  batchName,
}: {
  report: Findings;
  batchName: string | null;
}) => {
  const t = useTranslations("workspaces.files.wordDownload");
  const format = useFormatter();
  const title = titleFor(report);
  const line = (kind: "changes" | "comments" | "hidden") => {
    const names = findingPlaces(kind, report[kind]).map((place) =>
      t(`places.${place}`),
    );
    if (names.length === 0) {
      return null;
    }
    return (
      <li key={kind}>
        {t(`where.${kind}`, { places: format.list(names, { type: "unit" }) })}
      </li>
    );
  };
  const lines = [line("changes"), line("comments"), line("hidden")];
  return (
    <DialogHeader>
      <DialogTitle>{t(`title.${title}`)}</DialogTitle>
      {batchName && (
        <BidiText className="text-sm wrap-break-word">{batchName}</BidiText>
      )}
      <DialogDescription>
        {t(title === "hidden" ? "recipientHidden" : "recipient")}
      </DialogDescription>
      {lines.some(Boolean) && (
        <ul className="text-muted-foreground mt-2 space-y-1 text-sm">
          {lines}
        </ul>
      )}
    </DialogHeader>
  );
};

export const WordDownloadQuestion = ({
  question,
}: {
  question: DownloadQuestion;
}) => {
  const t = useTranslations();
  const { report, answer, target } = question;
  const popup = useRef<HTMLDivElement>(null);
  const wordButton = useRef<HTMLButtonElement>(null);
  const gate = useDesktopActionGate("edit-file");
  const { open, isOpening } = useDesktopFileOpen(target);
  const download = (
    <Button variant="outline" onClick={() => answer(true)}>
      {t("common.downloadAnyway")}
    </Button>
  );
  const word = target && (
    <CapabilityAction action={{ capability: "desktop" }} surface="control">
      {(props) => (
        <Button
          ref={wordButton}
          disabled={isOpening}
          disabledReason={t("workspaces.files.wordDownload.open")}
          onClick={containedHandler(wordButton, () =>
            gate.run(() => {
              detached(open(), "word-download.open");
              answer(false);
            }),
          )}
          {...props}
        >
          {t("workspaces.files.wordDownload.open")}
        </Button>
      )}
    </CapabilityAction>
  );
  return (
    <>
      <Dialog
        open
        onOpenChange={(visible) => {
          if (!visible) {
            answer(false);
          }
        }}
      >
        <DialogPopup
          ref={popup}
          initialFocus={() => {
            const button = wordButton.current;
            return button &&
              !button.disabled &&
              button.getAttribute("aria-disabled") !== "true"
              ? button
              : popup.current;
          }}
        >
          <FindingsHeader report={report} batchName={question.batchName} />
          <DialogFooter>
            <DecisionBar
              footer
              main={word ?? download}
              others={word ? [download] : []}
            />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <DesktopRequiredDialog {...gate.requiredDialog} />
    </>
  );
};
