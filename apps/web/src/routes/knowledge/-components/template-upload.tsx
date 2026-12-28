import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { AiActionIcon, PlusIcon, UploadIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";

import { CollectionEmpty } from "@/components/collection-empty";
import { EmptyScreen } from "@/components/empty-screen";
import { TemplatesPreview } from "@/components/empty-screen-scenes";
import { usePermissions } from "@/hooks/use-permissions";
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
  const canCreate = usePermissions({ template: ["create"] });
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

  const disabledReason = loading ? t("common.loading") : undefined;
  if (!canCreate) {
    return (
      <ScrollArea axis="vertical">
        <CollectionEmpty
          elsewhere={null}
          filters={null}
          layout="page"
          noRecords={
            <EmptyScreen
              description={t("templates.emptyDescription")}
              disabledReason={t("errors.api.forbidden")}
              icon={PlusIcon}
              label={t("templates.newTemplate")}
              onClick={onCreateBlank}
              preview={<TemplatesPreview />}
            />
          }
          search={null}
        />
      </ScrollArea>
    );
  }
  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="border-foreground/30 bg-background/80 pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl border-2 border-dashed">
          <p className="text-foreground text-sm font-medium">
            {t("templates.dropToCreate")}
          </p>
        </div>
      )}
      <ScrollArea axis="vertical">
        <CollectionEmpty
          elsewhere={null}
          filters={null}
          layout="page"
          noRecords={
            <EmptyScreen
              description={t("templates.emptyDescription")}
              disabledReason={disabledReason}
              icon={PlusIcon}
              label={t("templates.newTemplate")}
              onClick={onCreateBlank}
              preview={<TemplatesPreview />}
              secondaryAction={
                <>
                  <Button
                    disabled={loading}
                    disabledReason={disabledReason}
                    onClick={() =>
                      openFilePicker({
                        accept: ".docx",
                        onPick: ([file]) => discover(file),
                      })
                    }
                    variant="ghost"
                  >
                    <UploadIcon />
                    {discoverMutation.isPending
                      ? t("common.loading")
                      : t("templates.importFromDocument")}
                  </Button>
                  <Button
                    disabled={loading}
                    disabledReason={disabledReason}
                    onClick={() =>
                      openFilePicker({
                        accept: ".docx",
                        onPick: ([file]) => prepare(file),
                      })
                    }
                    variant="ghost"
                  >
                    <AiActionIcon />
                    {prepareMutation.isPending
                      ? t("common.loading")
                      : t("templates.studio.prepareWithAi")}
                  </Button>
                </>
              }
            />
          }
          search={null}
        />
      </ScrollArea>
    </div>
  );
};
