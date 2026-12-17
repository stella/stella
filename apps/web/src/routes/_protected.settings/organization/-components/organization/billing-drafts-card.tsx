import { useRef, useState } from "react";
import type { RefObject } from "react";

import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Field, FieldLabel } from "@stll/ui/field";
import { List, ListItem, ListItemContent, ListItemTitle } from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SearchField } from "@stll/ui/search-field";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";
import { stellaToast } from "@stll/ui/toast";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import type { SearchQuery } from "@/components/collection-empty.logic";
import { ContactPicker } from "@/components/contact-picker";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { SkillReviewPolicy } from "@/lib/knowledge/skill-access";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

import {
  BillingDraftsCardFrame,
  BillingDraftsCardPending,
} from "./billing-drafts-card.pending";
import {
  useBillingDraftSession,
  useBillingDraftSnapshot,
} from "./use-billing-draft-snapshot";

/** Placeholder knowledge files while the list loads. */
const KNOWLEDGE_FILE_ROWS_PENDING = [0, 1, 2] as const;

const billingDraftKeys = {
  all: () => ["billing-draft-configuration"] as const,
};
type BillingConfigurationUpdate = Omit<
  NonNullable<
    Parameters<
      (typeof api)["organization-settings"]["billing-drafts"]["post"]
    >[0]
  >,
  "expectedUpdatedAt"
>;
type KnowledgeFile = Extract<
  NonNullable<
    Awaited<
      ReturnType<
        (typeof api)["organization-settings"]["billing-drafts"]["knowledge-files"]["get"]
      >
    >["data"]
  >,
  { items: unknown }
>["items"][number];
type KnowledgeSave = {
  file: KnowledgeFile;
  source: string;
  expectedUpdatedAt: string;
};

const useBillingDraftsQueries = ({
  activeOrganizationId,
  userId,
  clientId,
  search,
  cursor,
  editingId,
  editingRevision,
}: {
  activeOrganizationId: string;
  userId: string;
  clientId: NonNullable<BillingConfigurationUpdate["clientId"]> | undefined;
  search: SearchQuery;
  cursor: string | undefined;
  editingId: KnowledgeFile["id"] | undefined;
  editingRevision: number;
}) => {
  const config = useResourceQuery({
    resourceReads: {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
    queryKey: [
      ...billingDraftKeys.all(),
      activeOrganizationId,
      userId,
      clientId,
    ],
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api["organization-settings"]["billing-drafts"].get({
          query: clientId ? { clientId } : {},
          fetch: { signal },
        }),
      ),
  });
  const files = useResourceQuery({
    resourceReads: {
      resources: [
        RESOURCE_TYPE.ORGANIZATION,
        RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      ],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
    queryKey: [
      ...billingDraftKeys.all(),
      "files",
      activeOrganizationId,
      userId,
      search,
      cursor,
    ],
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api["organization-settings"]["billing-drafts"][
          "knowledge-files"
        ].get({
          query: { query: search, ...(cursor ? { cursor } : {}) },
          fetch: { signal },
        }),
      ),
  });
  const editor = useResourceQuery({
    resourceReads: {
      resources: [
        RESOURCE_TYPE.ORGANIZATION,
        RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      ],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
    queryKey: [
      ...billingDraftKeys.all(),
      "editor",
      activeOrganizationId,
      userId,
      editingId,
      editingRevision,
    ],
    gcTime: 0,
    enabled: editingId !== undefined,
    queryFn: async ({ signal }) => {
      if (!editingId) {
        return panic("Knowledge editor query requires a file");
      }
      const filesRoute =
        api["organization-settings"]["billing-drafts"]["knowledge-files"];
      return unwrapApiResponse(
        await filesRoute({ resourceId: editingId }).get({ fetch: { signal } }),
      );
    },
  });
  return { config, files, editor };
};

export const BillingDraftsCard = () => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [client, setClient] = useState<{
    id: NonNullable<BillingConfigurationUpdate["clientId"]>;
    displayName: string;
  } | null>(null);
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const query = toSearchQuery(search);
  const [cursor, setCursor] = useState<string | undefined>();
  const {
    file: editing,
    open: setEditing,
    revision: editingRevision,
  } = useBillingDraftSession<KnowledgeFile>();
  const editorHandle = useRef<MarkdownHybridEditorHandle>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const [content, setContent] = useState<string | undefined>();
  const { config, files, editor } = useBillingDraftsQueries({
    activeOrganizationId,
    userId,
    clientId: client?.id,
    search: query,
    cursor,
    editingId: editing?.id,
    editingRevision,
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "organization-settings.billing-drafts.update",
    },
    mutationFn: async (body: BillingConfigurationUpdate) =>
      await invokeCapability(
        "organization-settings.billing-drafts.update",
        async (request) =>
          unwrapApiResponse(
            await api["organization-settings"]["billing-drafts"].post(
              {
                ...body,
                expectedUpdatedAt:
                  config.data?.updatedAt ??
                  panic("Billing settings must be loaded before updating"),
              },
              request,
            ),
          ),
      ),
    invalidate: billingDraftKeys.all(),
    errorToast: { title: t("errors.actionFailed") },
  });
  const save = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "skills.resources.update",
    },
    mutationFn: async ({ file, source, expectedUpdatedAt }: KnowledgeSave) =>
      await invokeCapability("skills.resources.update", async (request) =>
        unwrapApiResponse(
          await api
            .skills({ skillId: file.skillId })
            .resources.patch(
              { path: file.path, content: source, expectedUpdatedAt },
              request,
            ),
        ),
      ),
    invalidate: billingDraftKeys.all(),
    errorToast: { title: t("errors.actionFailed") },
    onSuccess: (data) => {
      if (data.proposalId) {
        stellaToast.add({
          type: "success",
          title: t("knowledge.agentSkills.reviewSaved"),
        });
      }
      setEditing(null);
    },
    onError: () => setEditorRevision((revision) => revision + 1),
  });
  if (config.isError) {
    return (
      <SettingsSection>
        <SettingsPanel>
          <QueryViewFeedback view={queryView(config)} />
        </SettingsPanel>
      </SettingsSection>
    );
  }
  if (!config.data) {
    return <BillingDraftsCardPending />;
  }
  const attachedIds = config.data.files
    .filter((file) => file.clientId === (client?.id ?? null))
    .map((file) => file.fileId);

  const nextCursor = files.data?.nextCursor;
  const disabledReason = canEdit
    ? t("common.saving")
    : t("errors.api.forbidden");

  return (
    <BillingDraftsCardFrame>
      {(files.isError || editor.isError) &&
        (files.isError ? (
          <QueryViewFeedback view={queryView(files)} />
        ) : (
          <QueryViewFeedback view={queryView(editor)} />
        ))}
      <Field layout="inline">
        <Switch
          checked={config.data.mode === "enabled"}
          disabled={!canEdit || mutation.isPending}
          disabledReason={disabledReason}
          onCheckedChange={(enabled) =>
            mutation.mutate({ mode: enabled ? "enabled" : "disabled" })
          }
        />
        <FieldLabel>
          {t("settings.organization.billingDrafts.title")}
        </FieldLabel>
      </Field>
      <div className="flex items-center gap-2">
        <Button
          aria-pressed={client === null}
          type="button"
          variant={client === null ? "secondary" : "outline"}
          onClick={() => setClient(null)}
        >
          {t("settings.organization.billingDrafts.firm")}
        </Button>
        <ContactPicker
          onSelect={(contact) =>
            setClient({
              id: toSafeId<"contact">(contact.id),
              displayName: contact.displayName,
            })
          }
        />
        {client && (
          <span className="text-sm">
            <BidiText>{client.displayName}</BidiText>
          </span>
        )}
      </div>
      {client && (
        <Field layout="inline">
          <Switch
            checked={config.data.timeBillingFormat === "ledes"}
            onCheckedChange={(enabled) =>
              mutation.mutate({
                clientId: client.id,
                timeBillingFormat: enabled ? "ledes" : "categories",
              })
            }
            disabled={!canEdit || mutation.isPending}
            disabledReason={disabledReason}
          />
          <FieldLabel>
            {t("settings.organization.billingDrafts.ledes")}
          </FieldLabel>
        </Field>
      )}
      <Link to="/knowledge/tools" className="text-sm underline">
        {t("navigation.knowledge")}
      </Link>
      <SearchField
        ref={searchFieldRef}
        value={search}
        onValueChange={(value) => {
          setSearch(value);
          setCursor(undefined);
        }}
        clearLabel={t("common.reset")}
        placeholder={t("common.search")}
      />
      <List>
        {files.isPending &&
          KNOWLEDGE_FILE_ROWS_PENDING.map((index) => (
            <ListItemSkeleton index={index} key={index} />
          ))}
        {files.data?.items.map((file) => (
          <BillingKnowledgeFileRow
            key={file.id}
            attached={attachedIds.includes(file.id)}
            canEdit={canEdit}
            file={file}
            mutationPending={mutation.isPending}
            savePending={save.isPending}
            onEdit={() => {
              if (editing?.id === file.id) {
                return;
              }
              setEditing(file);
              setContent(undefined);
            }}
            onToggle={(attach) => {
              let resourceIds = attachedIds.filter((id) => id !== file.id);
              if (attach) {
                resourceIds = client ? [...attachedIds, file.id] : [file.id];
              }
              mutation.mutate({
                ...(client ? { clientId: client.id } : {}),
                resourceIds,
              });
            }}
          />
        ))}
        {!files.isPending &&
          !files.isError &&
          files.data.items.length === 0 && (
            <CollectionEmpty
              filters={null}
              layout="list"
              noRecords={t("workspaces.filesystem.noFilesYet")}
              search={{
                query,
                onClear: () => {
                  setSearch("");
                  setCursor(undefined);
                },
                field: searchFieldRef,
              }}
            />
          )}
      </List>
      {(cursor !== undefined || nextCursor) && (
        <div className="flex items-center gap-2">
          {cursor !== undefined && (
            <Button
              type="button"
              variant="outline"
              onClick={() => setCursor(undefined)}
            >
              {t("common.reset")}
            </Button>
          )}
          {nextCursor && (
            <Button
              type="button"
              variant="outline"
              onClick={() => setCursor(nextCursor)}
            >
              {t("common.next")}
            </Button>
          )}
        </div>
      )}
      {editing && editor.data && (
        <BillingKnowledgeEditor
          canEdit={canEdit}
          key={editing.id}
          initial={editor.data}
          content={content}
          editorHandle={editorHandle}
          editorRevision={editorRevision}
          file={editing}
          saving={save.isPending}
          onClose={() => {
            setEditing(null);
            setContent(undefined);
          }}
          onContentChange={setContent}
          onSave={(source, snapshot) => {
            setContent(source);
            save.mutate({
              file: { ...editing, path: snapshot.path },
              source,
              expectedUpdatedAt: snapshot.updatedAt,
            });
          }}
        />
      )}
    </BillingDraftsCardFrame>
  );
};

type BillingKnowledgeFileRowProps = {
  attached: boolean;
  canEdit: boolean;
  file: KnowledgeFile;
  mutationPending: boolean;
  savePending: boolean;
  onEdit: () => void;
  onToggle: (attach: boolean) => void;
};

const BillingKnowledgeFileRow = ({
  attached,
  canEdit,
  file,
  mutationPending,
  savePending,
  onEdit,
  onToggle,
}: BillingKnowledgeFileRowProps) => {
  const t = useTranslations();
  const disabledReason = canEdit
    ? t("common.saving")
    : t("errors.api.forbidden");

  return (
    <ListItem>
      <Checkbox
        aria-label={file.path}
        checked={attached}
        disabled={!canEdit || mutationPending}
        onCheckedChange={onToggle}
      />
      <ListItemContent>
        <ListItemTitle>
          <BidiText>{file.path}</BidiText>
        </ListItemTitle>
        <p className="text-muted-foreground text-xs">{file.skillName}</p>
      </ListItemContent>
      <Button
        type="button"
        variant="ghost"
        disabled={!canEdit || savePending}
        disabledReason={disabledReason}
        onClick={onEdit}
      >
        {t("common.edit")}
      </Button>
    </ListItem>
  );
};

type BillingKnowledgeEditorProps = {
  canEdit: boolean;
  initial: {
    path: string;
    content: string;
    updatedAt: string;
    reviewPolicy: SkillReviewPolicy;
  };
  content: string | undefined;
  editorHandle: RefObject<MarkdownHybridEditorHandle | null>;
  editorRevision: number;
  file: KnowledgeFile;
  saving: boolean;
  onClose: () => void;
  onContentChange: (value: string) => void;
  onSave: (
    source: string,
    snapshot: BillingKnowledgeEditorProps["initial"],
  ) => void;
};

const BillingKnowledgeEditor = ({
  canEdit,
  initial,
  content,
  editorHandle,
  editorRevision,
  file,
  saving,
  onClose,
  onContentChange,
  onSave,
}: BillingKnowledgeEditorProps) => {
  const snapshot = useBillingDraftSnapshot(initial);
  const t = useTranslations();
  return (
    <div className="flex flex-col gap-3 rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">
          <BidiText>{file.path}</BidiText>
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {t("common.close")}
        </Button>
      </div>
      {snapshot.reviewPolicy === "second_admin" && (
        <p className="text-muted-foreground text-sm">
          {t("knowledge.agentSkills.reviewNotice")}
        </p>
      )}
      <MarkdownHybridEditor
        ref={editorHandle}
        key={`${file.id}:${editorRevision}`}
        markdown={content ?? snapshot.content}
        onMarkdownChange={onContentChange}
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        label={t("markdownEditor.rawLabel")}
        onOpenLink={openIsolatedWindow}
      />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          disabled={!canEdit || saving}
          disabledReason={
            canEdit ? t("common.saving") : t("errors.api.forbidden")
          }
          onClick={() => {
            if (!editorHandle.current) {
              panic("Knowledge editor save requires a mounted editor");
            }
            onSave(editorHandle.current.captureForSave(), snapshot);
          }}
        >
          {snapshot.reviewPolicy === "second_admin"
            ? t("knowledge.agentSkills.reviewSave")
            : t("common.save")}
        </Button>
      </div>
    </div>
  );
};
