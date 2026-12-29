import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";

export const AudioRetentionWarning = ({
  id,
  model,
  recording = false,
}: {
  id?: string;
  model: {
    displayName: string;
    provider?: string | null;
  };
  recording?: boolean;
}) => {
  const t = useTranslations("dictation.destination");
  const transcribe = useTranslations("transcribe.destination");
  const provider = model.provider?.trim() || model.displayName;
  const title = t("retentionSummary", { provider });
  const text = recording
    ? transcribe("retainsData", { provider })
    : t("retainsDataWarning", { provider });
  return (
    <div
      className="text-muted-foreground flex items-center gap-1.5 text-xs"
      id={id}
      role="alert"
    >
      <span
        aria-hidden="true"
        className="bg-warning size-1.5 shrink-0 rounded-full"
      />
      <DottedDetail
        title={
          recording ? (
            model.displayName
          ) : (
            <span className="sr-only">{provider}</span>
          )
        }
        detail={text}
      >
        {title}
      </DottedDetail>
    </div>
  );
};
