import { useSyncExternalStore } from "react";

import { DirectionProvider } from "@base-ui/react/direction-provider";
import { IntlProvider, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { FileInput } from "@stll/ui/file-input";
import { Heading } from "@stll/ui/heading";
import { Label } from "@stll/ui/label";
import { cn } from "@stll/ui/utils";

import type { createFileComparisonRuntime } from "./runtime";

type FileComparisonProps = {
  runtime: ReturnType<typeof createFileComparisonRuntime>;
};
const Content = ({ runtime }: FileComparisonProps) => {
  const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const t = useTranslations();
  const activeUploadReason = snapshot.message || t("preparingUpload");
  const comparisonDisabledReason = (() => {
    if (snapshot.uploadPhase === "active") {
      return activeUploadReason;
    }
    return t("chooseComparisonFiles");
  })();
  return (
    <main
      aria-labelledby="title"
      className="bg-background text-foreground grid gap-3 p-4"
    >
      <Heading id="title" level={1} variant="section">
        {t("comparisonTitle")}
      </Heading>
      <p className="text-muted-foreground text-sm">{t("comparisonNote")}</p>
      <section className="grid gap-2">
        <Label id="base-label">{t("original")}</Label>
        <FileInput
          aria-labelledby="base-label"
          disabled={snapshot.uploadPhase === "active"}
          disabledReason={activeUploadReason}
          file={snapshot.base}
          onFileChange={runtime.selectBase}
          chooseLabel={t("chooseFile")}
          emptyLabel={t("noFileChosen")}
          accept=".docx"
        />
      </section>
      <section className="grid gap-2">
        <Label id="target-label">{t("revised")}</Label>
        <FileInput
          aria-labelledby="target-label"
          disabled={snapshot.uploadPhase === "active"}
          disabledReason={activeUploadReason}
          file={snapshot.target}
          onFileChange={runtime.selectTarget}
          chooseLabel={t("chooseFile")}
          emptyLabel={t("noFileChosen")}
          accept=".docx"
        />
      </section>

      <Button
        className="w-full"
        id="upload"
        disabled={
          snapshot.uploadPhase === "active" ||
          !snapshot.base ||
          !snapshot.target
        }
        disabledReason={comparisonDisabledReason}
        onClick={() => {
          runtime.detached(runtime.upload(), "fileComparison.upload");
        }}
      >
        {t("uploadForRedline")}
      </Button>
      <p
        id="status"
        role="status"
        aria-live="polite"
        className={cn(
          "min-h-5 text-sm",
          snapshot.status === "error" && "text-destructive",
          snapshot.status === "success" && "text-foreground",
        )}
      >
        {snapshot.message}
      </p>
    </main>
  );
};
export const FileComparison = ({ runtime }: FileComparisonProps) => {
  const { locale } = useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
  );
  return (
    <IntlProvider locale={locale.formattingLocale} messages={locale.messages}>
      <DirectionProvider direction={locale.direction}>
        <Content runtime={runtime} />
      </DirectionProvider>
    </IntlProvider>
  );
};
