import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { AiActionIcon, SparklesIcon, UploadIcon } from "@stll/ui/icons";
import { TextSeparator } from "@stll/ui/separator";
import { cn } from "@stll/ui/utils";

import { api } from "@/lib/api";
import { isDocxFile } from "@/lib/consts";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

type DiscoverResponse = Awaited<ReturnType<typeof api.templates.discover.post>>;

type DiscoverData = Exclude<
  NonNullable<Extract<DiscoverResponse, { data: unknown }>["data"]>,
  Response
>;

type TemplateUploadProps = {
  onCreateBlank: () => void;
  onDiscovered: (file: File, schema: DiscoverData) => void;
};

export const TemplateUpload = ({
  onCreateBlank,
  onDiscovered,
}: TemplateUploadProps) => {
  const t = useTranslations();
  const [isDragOver, setIsDragOver] = useState(false);

  const discoverMutation = useMutation({
    mutationFn: async (file: File) => {
      const response = await api.templates.discover.post({ file });
      if (response.error) {
        throw toAPIError(response.error);
      }
      const { data } = response;
      if (data instanceof Response) {
        panic("Unexpected response shape");
      }
      return { file, data };
    },
    onSuccess: ({ file, data }) => {
      onDiscovered(file, data);
    },
    onError: (error) => {
      notifyUserError(error, t("templates.discoveryFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });
  // "Prepare with AI": the model marks up a finished document into a template,
  // then we discover the result so it flows into the same configure step,
  // pre-filled with the suggested fields (types + AI prompts ride in the
  // embedded manifest and are preserved on create).
  const prepareMutation = useMutation({
    mutationFn: async (file: File) => {
      const response = await api.templates.prepare.post({ file });
      // /prepare returns the marked-up docx as base64 JSON; decode it back to
      // bytes, then discover.
      const bytes = Uint8Array.from(
        atob(unwrapApiResponse(response).docxBase64),
        (ch) => ch.codePointAt(0) ?? 0,
      );
      const prepared = new File([bytes], file.name, { type: DOCX_MIME_TYPE });
      const discovered = await api.templates.discover.post({ file: prepared });
      if (discovered.error) {
        throw toAPIError(discovered.error);
      }
      const { data } = discovered;
      if (data instanceof Response) {
        panic("Unexpected response shape");
      }
      return { file: prepared, data };
    },
    onSuccess: ({ file, data }) => {
      onDiscovered(file, data);
    },
    onError: (error) => {
      notifyUserError(error, t("templates.discoveryFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });

  const loading = discoverMutation.isPending || prepareMutation.isPending;

  const mutateDiscover = discoverMutation.mutate;
  const discover = (file: File) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    mutateDiscover(file);
  };

  const mutatePrepare = prepareMutation.mutate;
  const prepare = (file: File) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    mutatePrepare(file);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files.item(0);
    if (file) {
      discover(file);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <div
        className={cn(
          "flex w-full max-w-md flex-col items-center gap-4 rounded-xl border-2 border-dashed p-10",
          isDragOver
            ? "border-foreground/30 bg-accent/50 shadow-primary/20 shadow-lg"
            : "border-border shadow-none",
        )}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        <div className="bg-muted flex size-12 items-center justify-center rounded-lg">
          <SparklesIcon className="text-muted-foreground size-6" />
        </div>

        <div className="text-center">
          <h2 className="text-base font-semibold">
            {t("templates.uploadTitle")}
          </h2>
          <p className="text-muted-foreground mt-1 text-sm">
            {t("templates.uploadDescription")}
          </p>
        </div>

        {/* Primary: author the template directly in the Studio. */}
        <div className="flex w-full flex-col items-center gap-2">
          <Button
            className="w-full"
            disabled={loading}
            disabledReason={t("common.loading")}
            onClick={onCreateBlank}
          >
            {t("templates.createInStudio")}
          </Button>
          <p className="text-muted-foreground text-center text-xs">
            {t("templates.createInStudioHint")}
          </p>
          <p className="text-muted-foreground text-center text-xs">
            {t("styleSets.pickerDescription")}
          </p>
        </div>

        {/* Secondary: import an existing document (upload or AI markup). */}
        <TextSeparator className="w-full gap-2">
          {t("templates.orImportFromDocument")}
        </TextSeparator>

        <div className="flex flex-col items-center gap-2">
          <div className="flex items-center gap-2">
            <Button
              disabled={loading}
              disabledReason={t("common.loading")}
              onClick={() =>
                openFilePicker({
                  accept: ".docx",
                  onPick: ([file]) => discover(file),
                })
              }
              size="sm"
              variant="outline"
            >
              <UploadIcon />
              {loading ? t("common.loading") : t("common.chooseFile")}
            </Button>
            <Button
              disabled={loading}
              disabledReason={t("common.loading")}
              onClick={() =>
                openFilePicker({
                  accept: ".docx",
                  onPick: ([file]) => prepare(file),
                })
              }
              size="sm"
              variant="outline"
            >
              <AiActionIcon />
              {t("templates.studio.prepareWithAi")}
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">
            {t("templates.dragAndDrop")}
          </p>
        </div>
      </div>
    </div>
  );
};
