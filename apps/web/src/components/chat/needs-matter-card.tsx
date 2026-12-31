import { useDeferredValue, useMemo, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { toolReturnOf } from "@stll/api-contract/chat-approved-call";
import { buildCreateDocumentDownloadFileName } from "@stll/api-contract/chat-create-document";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  ArrowRightIcon,
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FilePlusIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";

import { useChatMatters } from "@/components/chat/chat-matters-context";
import type {
  ChatUITools,
  RegisteredChatUIToolCallPart,
} from "@/components/chat/chat-ui-tools-types";
import { normalizeCreateDocumentInput } from "@/components/chat/create-document-draft.logic";
import { DraftVerificationNote } from "@/components/chat/draft-verification-note";
import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { DocumentIcon } from "@/components/document-icon";
import {
  createDraftLetterhead,
  type DraftLetterhead,
} from "@/components/letterhead/draft-letterhead";
import { useDocumentLetterhead } from "@/components/letterhead/use-document-letterhead";
import { MarkdownPreview } from "@/components/markdown-preview";
import { filterMatterPickerItems } from "@/components/matter-picker-search.logic";
import { detached } from "@/lib/detached";
import type { QueryView } from "@/lib/query-view.logic";

type CreateDocumentPart = Extract<
  RegisteredChatUIToolCallPart,
  { name: "create-document" }
>;
type CreateDocumentInput = ChatUITools["create-document"]["input"];
type CreateDocumentOutput = ChatUITools["create-document"]["output"];
type CreateDocumentSuccess = Extract<CreateDocumentOutput, { success: true }>;
type CreateDocumentMatterSuccess = Extract<
  CreateDocumentSuccess,
  { entityId: string }
>;

export type CreateDocumentDestination =
  | { type: "matter"; matterId: string; letterhead: DraftLetterhead }
  | { type: "download"; letterhead: DraftLetterhead };

export type NeedsMatterMatter = {
  id: string;
  name: string;
  color: string | null;
  client: { displayName: string } | null;
};

type NeedsMatterCardProps = {
  part: CreateDocumentPart;
  /**
   * Files the draft into a matter or downloads it. Omitted where the reader
   * only reads the chat: the card then shows the draft without its choices.
   */
  onResolve?:
    | ((
        toolCallId: string,
        destination: CreateDocumentDestination,
        input: CreateDocumentInput,
      ) => Promise<void> | void)
    | undefined;
  onOpenCreated: (output: CreateDocumentMatterSuccess) => Promise<void> | void;
  onOpenDraft?: ((toolCallId: string) => void) | undefined;
};

const isCreateDocumentToolFailureState = (
  part: CreateDocumentPart,
): boolean => {
  switch (part.state) {
    case "error":
    case "approval-requested":
    case "approval-responded":
      return true;
    case "awaiting-input":
    case "input-streaming":
    case "input-complete":
    case "complete":
      return false;
    default:
      part.state satisfies never;
      return panic(`Unhandled state: ${String(part.state)}`);
  }
};

export const NeedsMatterCard = ({
  part,
  onResolve,
  onOpenCreated,
  onOpenDraft,
}: NeedsMatterCardProps) => {
  const { createDocumentMattersView } = useChatMatters();
  const t = useTranslations();

  if (isCreateDocumentToolFailureState(part)) {
    return (
      <CreatedFailureCard message={t("chat.createDocument.failedHeader")} />
    );
  }

  // Streaming-tolerant input read. The runtime exposes the canonical parsed
  // input on the part; show whatever has arrived so far.
  const partialInput =
    part.state === "input-streaming" ||
    part.state === "input-complete" ||
    part.state === "complete"
      ? normalizeCreateDocumentInput(part.input)
      : null;
  const name = partialInput?.name ?? "";
  const sourcePreview = partialInput?.source ?? "";

  const isStreaming = part.state === "input-streaming";
  const completedOutput =
    part.state === "complete" ? toolReturnOf(part.output) : undefined;
  const readyDraftOutput =
    completedOutput?.success === true &&
    "destination" in completedOutput &&
    completedOutput.destination === "draft"
      ? completedOutput
      : null;
  // Destination actions mutate an already completed draft. Waiting for the
  // draft settlement makes a second TanStack `addToolResult` structurally
  // impossible and avoids racing the automatic draft completion.
  const isAwaitingMatter = readyDraftOutput !== null && onResolve !== undefined;
  const successfulOutput =
    completedOutput?.success === true && readyDraftOutput === null
      ? completedOutput
      : null;
  const failedOutput =
    completedOutput?.success === false ? completedOutput : null;

  if (successfulOutput) {
    return (
      <CreatedSuccessCard onOpen={onOpenCreated} output={successfulOutput} />
    );
  }

  if (failedOutput) {
    return <CreatedFailureCard message={failedOutput.message} />;
  }

  const handleMatterContinue = async (
    matterId: string,
    letterhead: DraftLetterhead,
  ) => {
    if (!partialInput?.source || onResolve === undefined) {
      return;
    }
    const fullInput: CreateDocumentInput = {
      name: partialInput.name ?? "Untitled",
      source: partialInput.source,
    };
    await onResolve(
      part.id,
      { type: "matter", matterId, letterhead },
      fullInput,
    );
  };

  const handleDownload = async (letterhead: DraftLetterhead) => {
    if (!partialInput?.source || onResolve === undefined) {
      return;
    }
    const fullInput: CreateDocumentInput = {
      name: partialInput.name ?? "Untitled",
      source: partialInput.source,
    };
    await onResolve(part.id, { type: "download", letterhead }, fullInput);
  };

  return (
    <div className="border-border bg-muted-subtle my-1 rounded-lg border text-sm">
      <div className="flex items-center gap-2 px-3 py-2">
        <FilePlusIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium">
          {isStreaming
            ? t("chat.createDocument.headerStreaming")
            : t("chat.createDocument.headerReady")}
        </span>
        {isAwaitingMatter && onOpenDraft !== undefined && (
          <Button
            className="ms-auto"
            onClick={() => onOpenDraft(part.id)}
            size="xs"
            variant="ghost"
          >
            {t("chat.createDocument.openInFolio")}
          </Button>
        )}
        {isStreaming && (
          <Loader
            className="ms-auto size-3.5 shrink-0"
            label={t("common.loading")}
            size="sm"
          />
        )}
      </div>

      {readyDraftOutput !== null &&
      readyDraftOutput.verification !== undefined ? (
        <DraftVerificationNote verification={readyDraftOutput.verification} />
      ) : null}

      <DocumentPreview name={name} source={sourcePreview} />

      {isAwaitingMatter && (
        <MatterPickerSection
          key={part.id}
          view={createDocumentMattersView}
          onDownload={handleDownload}
          onContinue={handleMatterContinue}
        />
      )}
    </div>
  );
};

type DocumentPreviewProps = {
  name: string;
  source: string;
};

const DocumentPreview = ({ name, source }: DocumentPreviewProps) => {
  const t = useTranslations();
  const snippet = useMemo(() => extractPreviewSnippet(source), [source]);
  const fileName = name ? buildCreateDocumentDownloadFileName(name) : "";

  if (!name && !snippet) {
    return null;
  }

  return (
    <div className="border-border-subtle flex gap-3 border-t px-3 py-3">
      <DocumentThumbnail />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {fileName && (
          <TruncatedText
            className="text-xs font-semibold"
            dir="auto"
            render={<p />}
          >
            {fileName}
          </TruncatedText>
        )}
        {snippet ? (
          <MarkdownPreview className="text-muted-foreground max-h-15 overflow-hidden text-xs leading-5 wrap-break-word [&_h1]:mb-0 [&_h1]:text-xs [&_h2]:mb-0 [&_h2]:text-xs [&_h3]:mb-0 [&_h3]:text-xs [&_p]:my-0">
            {snippet}
          </MarkdownPreview>
        ) : (
          <p className="text-muted-foreground text-xs italic">
            {t("chat.createDocument.previewWaiting")}
          </p>
        )}
      </div>
    </div>
  );
};

const DocumentThumbnail = () => (
  <div className="bg-background border-border-subtle flex h-16 w-12 shrink-0 items-center justify-center rounded-sm border shadow-sm">
    <DocumentIcon
      className="size-9"
      fileName="document.docx"
      mimeType={DOCX_MIME_TYPE}
    />
  </div>
);

// Strip the source `@`-directives (`@title`, `@clause`, etc.)
// so the preview shows readable text instead of compiler input.
const extractPreviewSnippet = (source: string): string => {
  if (!source) {
    return "";
  }
  const trimmed = source.trim();
  if (!trimmed) {
    return "";
  }
  const lines = trimmed.split(/\r?\n/u);
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("@doc")) {
      continue;
    }
    if (line.startsWith("@")) {
      const stripped = line.replace(/^@\w+\s*/u, "").trim();
      if (stripped) {
        out.push(stripped);
      }
      continue;
    }
    out.push(line);
    if (out.join(" ").length > 360) {
      break;
    }
  }
  return out.join("\n").slice(0, 480);
};

type MatterReadErrorProps = {
  retry: Extract<
    QueryView<readonly NeedsMatterMatter[], unknown>,
    { type: "error" }
  >["retry"];
};

const MatterReadError = ({ retry }: MatterReadErrorProps) => {
  const t = useTranslations();
  return (
    <div className="flex items-center gap-2 text-xs" role="alert">
      <span className="text-destructive">{t("common.somethingWentWrong")}</span>
      <Button
        onClick={() => detached(retry(), "needs-matter-card.retry")}
        size="xs"
        variant="ghost"
      >
        {t("common.retry")}
      </Button>
    </div>
  );
};

type MatterPickerSectionProps = {
  view: QueryView<readonly NeedsMatterMatter[], unknown>;
  onContinue: (
    matterId: string,
    letterhead: DraftLetterhead,
  ) => Promise<void> | void;
  onDownload: (letterhead: DraftLetterhead) => Promise<void> | void;
};

type MatterAssignmentDisabledReasonOptions = {
  isDownloading: boolean;
  isSubmitting: boolean;
  t: (
    key: "common.downloading" | "common.saving" | "common.selectAMatter",
  ) => string;
};

const matterAssignmentDisabledReason = ({
  isDownloading,
  isSubmitting,
  t,
}: MatterAssignmentDisabledReasonOptions) => {
  if (isDownloading) {
    return t("common.downloading");
  }
  if (isSubmitting) {
    return t("common.saving");
  }
  return t("common.selectAMatter");
};

const MatterPickerSection = ({
  view,
  onContinue,
  onDownload,
}: MatterPickerSectionProps) => {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const deferredSearch = useDeferredValue(search);
  const [selectedMatterId, setSelectedMatterId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);

  const queryClient = useQueryClient();
  const { control, disabledReason, organizationId, userId, revision } =
    useDocumentLetterhead(isSubmitting || isDownloading);
  const letterhead = useMemo(
    () =>
      createDraftLetterhead({ queryClient, organizationId, userId, revision }),
    [queryClient, organizationId, userId, revision],
  );
  const matters = view.type === "items" ? view.items : [];
  const selectedMatter = matters.find(
    (matter) => matter.id === selectedMatterId,
  );

  const filtered = filterMatterPickerItems({
    getClientLabel: (matter) => matter.client?.displayName ?? "",
    items: matters,
    query: toSearchQuery(deferredSearch),
  });

  const handleContinue = async () => {
    if (!selectedMatter || isSubmitting || isDownloading) {
      return;
    }
    setIsSubmitting(true);
    try {
      await onContinue(selectedMatter.id, letterhead);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDownload = async () => {
    if (isSubmitting || isDownloading) {
      return;
    }
    setIsDownloading(true);
    try {
      await onDownload(letterhead);
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <>
      <div className="border-border-subtle space-y-2 border-t px-3 py-3">
        <p className="text-xs">{t("chat.createDocument.pickMatterPrompt")}</p>

        <SearchField
          aria-label={t("inspector.matterPicker.searchPlaceholder")}
          ref={searchFieldRef}
          clearLabel={t("common.clearSearch")}
          dir={contentDir(search)}
          disabled={isSubmitting || isDownloading}
          disabledReason={
            isDownloading ? t("common.downloading") : t("common.saving")
          }
          onValueChange={setSearch}
          placeholder={t("inspector.matterPicker.searchPlaceholder")}
          value={search}
        />

        {view.type === "items" && view.refetchError !== undefined && (
          <MatterReadError retry={view.retry} />
        )}

        {(() => {
          switch (view.type) {
            case "pending":
              return (
                <p className="text-muted-foreground py-2 text-center text-xs">
                  {t("common.loading")}
                </p>
              );
            case "error":
              return <MatterReadError retry={view.retry} />;
            case "empty":
              return (
                <p className="text-muted-foreground py-2 text-center text-xs">
                  {t("inspector.matterPicker.empty")}
                </p>
              );
            case "items":
              break;
            default:
              view satisfies never;
              return panic("Unhandled matter query state");
          }
          if (filtered.length === 0) {
            // A failed refetch has said so above; an empty cache with no
            // search is not an empty answer. A search still names its miss.
            if (
              view.refetchError !== undefined &&
              toSearchQuery(deferredSearch) === ""
            ) {
              return null;
            }
            return (
              <div className="py-2">
                <CollectionEmpty
                  filters={null}
                  elsewhere={null}
                  layout="inline"
                  noRecords={t("inspector.matterPicker.empty")}
                  search={{
                    // The search `filtered` answers.
                    query: toSearchQuery(deferredSearch),
                    onClear: () => setSearch(""),
                    field: searchFieldRef,
                  }}
                />
              </div>
            );
          }
          return (
            <div className="max-h-56 overflow-y-auto rounded-md border">
              {filtered.map((m) => {
                const isSelected = m.id === selectedMatterId;
                return (
                  <Button
                    aria-pressed={isSelected}
                    disabled={isSubmitting || isDownloading}
                    disabledReason={
                      isDownloading
                        ? t("common.downloading")
                        : t("common.saving")
                    }
                    key={m.id}
                    onClick={() => setSelectedMatterId(m.id)}
                    selected={isSelected}
                    size="row"
                    variant="ghost"
                  >
                    <MatterIcon className="size-3.5 shrink-0" matter={m} />
                    {/* Menu rows name their item in regular weight. */}
                    <TruncatedText
                      className="flex-1 font-normal"
                      render={<BidiText as="span" />}
                    >
                      {m.name}
                    </TruncatedText>
                    {m.client?.displayName && (
                      <BidiText
                        as="span"
                        className="text-muted-foreground text-3xs shrink-0 font-normal"
                      >
                        {m.client.displayName}
                      </BidiText>
                    )}
                  </Button>
                );
              })}
            </div>
          );
        })()}
      </div>

      {control}
      <div className="border-border-subtle flex items-center justify-end gap-2 border-t px-3 py-2">
        <Button
          disabled={disabledReason !== null || isSubmitting || isDownloading}
          disabledReason={
            disabledReason ??
            (isDownloading ? t("common.downloading") : t("common.saving"))
          }
          onClick={() => {
            detached(handleDownload(), "needs-matter-card.download");
          }}
          size="sm"
          type="button"
          variant="ghost"
        >
          <DownloadIcon className="size-3.5" />
          {isDownloading ? t("common.loading") : t("common.download")}
        </Button>
        <Button
          disabled={
            disabledReason !== null ||
            selectedMatter === undefined ||
            isSubmitting ||
            isDownloading
          }
          disabledReason={
            disabledReason ??
            matterAssignmentDisabledReason({
              isDownloading,
              isSubmitting,
              t,
            })
          }
          onClick={() => {
            detached(handleContinue(), "needs-matter-card.continue");
          }}
          size="sm"
          type="button"
        >
          {isSubmitting
            ? t("common.loading")
            : t("chat.createDocument.continue")}
        </Button>
      </div>
    </>
  );
};

type CreatedSuccessCardProps = {
  output: CreateDocumentSuccess;
  onOpen: (output: CreateDocumentMatterSuccess) => Promise<void> | void;
};

const CreatedSuccessCard = ({ output, onOpen }: CreatedSuccessCardProps) => {
  const t = useTranslations();
  const matterOutput = "entityId" in output ? output : null;
  const canOpen =
    matterOutput !== null &&
    Boolean(matterOutput.entityId) &&
    Boolean(matterOutput.workspaceId);

  const body = (
    <>
      <DocumentThumbnail />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <TruncatedText
          className="text-xs font-semibold"
          render={<BidiText as="span" />}
        >
          {output.fileName}
        </TruncatedText>
        {canOpen && (
          <span className="text-muted-foreground text-2xs inline-flex items-center gap-1">
            {t("chat.createDocument.openInFolio")}
            <DirectionalIcon
              className="size-3 shrink-0"
              icon={ArrowRightIcon}
            />
          </span>
        )}
      </div>
      {canOpen && (
        <ExternalLinkIcon className="text-muted-foreground size-3.5 shrink-0" />
      )}
    </>
  );

  return (
    <div className="border-border bg-muted-subtle my-1 rounded-lg border text-sm">
      <div className="flex items-center gap-2 px-3 py-2">
        <FilePlusIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium">{t("chat.createDocument.created")}</span>
        <CheckIcon className="text-success ms-auto size-3.5 shrink-0" />
      </div>
      {canOpen ? (
        <Button
          className="flex w-full"
          onClick={() => {
            detached(onOpen(matterOutput), "needs-matter-card.open");
          }}
          variant="plain"
        >
          <span className="border-border-subtle hover:bg-muted flex w-full items-center gap-3 border-t px-3 py-3">
            {body}
          </span>
        </Button>
      ) : (
        <div className="border-border-subtle flex w-full items-center gap-3 border-t px-3 py-3 text-start">
          {body}
        </div>
      )}
    </div>
  );
};

const CreatedFailureCard = ({ message }: { message: string }) => {
  const t = useTranslations();
  return (
    <div className="border-border bg-muted-subtle my-1 rounded-lg border text-sm">
      <div className="flex items-center gap-2 px-3 py-2">
        <FilePlusIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium">
          {t("chat.createDocument.failedHeader")}
        </span>
      </div>
      <p className="border-border-subtle text-muted-foreground border-t px-3 py-3 text-xs">
        {message}
      </p>
    </div>
  );
};
