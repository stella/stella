import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import {
  ReviewDiffDeletion,
  ReviewDiffInsertion,
  ReviewDiffText,
} from "@stll/ui/review-diff-text";

import { MessageResponse } from "@/components/ai-elements/message";
import { useMessageLocale } from "@/i18n/message-locale";

import { answerPreview } from "./answer-preview.logic";

const reviewParts = {
  ins: ({ children }: { children?: ReactNode }) => (
    <ReviewDiffInsertion>{children}</ReviewDiffInsertion>
  ),
  del: ({ children }: { children?: ReactNode }) => (
    <ReviewDiffDeletion>{children}</ReviewDiffDeletion>
  ),
};

type AnswerPreviewProps = {
  original: string;
  replacement: string;
};

export const AnswerPreviewBlocks = ({
  original,
  replacement,
}: AnswerPreviewProps) => (
  <div className="space-y-2">
    <ReviewDiffDeletion className="block">
      <MessageResponse mode="static" className="h-auto">
        {original}
      </MessageResponse>
    </ReviewDiffDeletion>
    <ReviewDiffInsertion className="block">
      <MessageResponse mode="static" className="h-auto">
        {replacement}
      </MessageResponse>
    </ReviewDiffInsertion>
  </div>
);

export const AnswerPreview = ({
  original,
  replacement,
}: AnswerPreviewProps) => {
  const t = useTranslations();
  const locale = useMessageLocale();
  const preview = answerPreview(original, replacement);
  const label = (marks: readonly string[]) => {
    const labels = [];
    if (marks.includes("strong")) {
      labels.push(t("folio.bold"));
    }
    if (marks.includes("emphasis")) {
      labels.push(t("folio.italic"));
    }
    return (
      labels.join(", ") || t("bilingualTranslate.kinds.paragraph")
    ).toLocaleLowerCase(locale);
  };
  if (preview.kind === "blocks") {
    return (
      <AnswerPreviewBlocks original={original} replacement={replacement} />
    );
  }
  if (preview.kind === "inline") {
    return (
      <MessageResponse
        mode="static"
        className="h-auto"
        components={reviewParts}
        rehypePlugins={[preview.plugin]}
      >
        {replacement}
      </MessageResponse>
    );
  }
  const oldLabel = label(preview.before.marks);
  const newLabel = label(preview.after.marks);
  const from = preview.before.links.join(" ");
  const to = preview.after.links.join(" ");
  return (
    <div className="space-y-2">
      <div className="text-muted-foreground text-xs">
        {from !== to ? (
          <>
            {t("chat.answerEdit.linkAddress")}{" "}
            <bdi dir="ltr">
              <ReviewDiffText
                segments={[
                  { type: "delete", text: from },
                  { type: "equal", text: " " },
                  { type: "insert", text: to },
                ]}
              />
            </bdi>
          </>
        ) : (
          <>
            {t("chat.answerEdit.formatKind")}
            {oldLabel !== newLabel && (
              <>
                : {oldLabel} → {newLabel}
              </>
            )}
          </>
        )}
      </div>
      <MessageResponse mode="static" className="h-auto">
        {replacement}
      </MessageResponse>
    </div>
  );
};
