import { useState } from "react";

import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { useMountEffect, useMountLayoutEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { LazyPart } from "@/components/lazy-part";
import { getTranslator } from "@/i18n/i18n-store";
import {
  type DownloadQuestion,
  registerDownloadVisit,
} from "@/lib/files/word-download";

const warn = (name: string, answer: (yes: boolean) => void) => {
  const t = getTranslator();
  const id = stellaToast.warning(stripDirectionalControls(name), {
    description: t("workspaces.files.docxInspectionUnavailable"),
    timeout: 0,
    onClose: () => answer(false),
    action: { label: t("common.download"), onClick: () => answer(true) },
  });
  return () => stellaToast.close(id);
};

const Unavailable = ({ question }: { question: DownloadQuestion }) => {
  useMountEffect(() => {
    question.answer("unavailable");
  });
  return null;
};

const loadQuestion = async () => ({
  default: (await import("./word-download-question")).WordDownloadQuestion,
});

/** Mounted once per signed-in member and organization. */
export const WordDownloadHost = ({
  load = loadQuestion,
  inspect,
}: {
  load?: typeof loadQuestion;
  inspect?: Parameters<typeof registerDownloadVisit>[2];
}) => {
  const [question, show] = useState<DownloadQuestion | null>(null);
  useMountLayoutEffect(() => registerDownloadVisit(show, warn, inspect));
  return question ? (
    <LazyPart
      key={question.id}
      load={load}
      props={{ question }}
      failure={() => <Unavailable question={question} />}
    />
  ) : null;
};
