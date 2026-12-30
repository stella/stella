import { lazy, Suspense, useState } from "react";

import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { useMountLayoutEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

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

const Prompt = lazy(async () => ({
  default: (await import("./word-download-question")).WordDownloadQuestion,
}));

/** Mounted once per signed-in member and organization. */
export const WordDownloadHost = () => {
  const [question, show] = useState<DownloadQuestion | null>(null);
  useMountLayoutEffect(() => registerDownloadVisit(show, warn));
  return question ? (
    <Suspense fallback={null}>
      <Prompt key={question.id} question={question} />
    </Suspense>
  ) : null;
};
