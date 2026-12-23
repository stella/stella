import { useTranslations } from "use-intl";

import { libraryConversionPrompt } from "@stll/api-contract/library-conversion-prompt";

import { CopyControl } from "@/components/copy-control";
import { externalApiOrigin } from "@/lib/api-origins";

/**
 * Instructions a person copies for their own agent, which turns a PDF, Word or
 * other source into a book the library reads with its links to the law.
 */
export const ConvertSourceRow = () => {
  const t = useTranslations();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-start">
      <div className="min-w-48 flex-1">
        <p className="text-xs font-medium">
          {t("internalLibrary.convertSourceTitle")}
        </p>
        <p className="text-muted-foreground text-xs text-pretty">
          {t("internalLibrary.convertSourceHint")}
        </p>
      </div>
      <CopyControl
        label={t("internalLibrary.convertSourceCopy")}
        size="sm"
        text={libraryConversionPrompt({ serverUrl: externalApiOrigin() })}
        variant="outline"
      />
    </div>
  );
};
