import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { ListItem, ListItemContent, ListItemTitle } from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SearchField } from "@stll/ui/search-field";
import { SettingsPanel, SettingsRow, settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { BlockingFields } from "@/components/blocking-form";
import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import type { SearchQuery } from "@/components/collection-empty.logic";
import { ContactPicker } from "@/components/contact-picker";
import { useReadSkillAgain } from "@/components/inspector/skill-history/use-read-skill-again";
import { useSkillText } from "@/components/inspector/skill-history/use-skill-text";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { hasOpenSkillTabs } from "@/components/skill-publishing/sync-skill-tabs";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation, useResourceQuery } from "@/lib/workspace-realtime";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";

import { AIFirmRule, useRuleValue } from "./ai-firm-rule";
import {
  BILLING_DRAFTS_ROW_ID,
  BillingDraftsControlsPending,
  BillingDraftsSwitchFrame,
} from "./billing-drafts-card.pending";
import { BillingSkillPublishOffer } from "./billing-skill-publish-offer";
import {
  useBillingDraftSession,
  useBillingDraftSnapshot,
} from "./use-billing-draft-snapshot";

/** Placeholder knowledge files while the list loads. */
const KNOWLEDGE_FILE_ROWS_PENDING = [0, 1, 2] as const;

/** Names the electronic billing row (`settingsRowIds`). */
const BILLING_LEDES_ROW_ID = "ai-billing-drafts-ledes";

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
  skillId: KnowledgeFile["skillId"];
  path: string;
  content: string;
  expectedCopyVersion: string;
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
      // Publishing a skill makes its chosen files count.
      resources: [
        RESOURCE_TYPE.ORGANIZATION,
        RESOURCE_TYPE.AGENT_SKILL,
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

type DraftClient = {
  id: NonNullable<BillingConfigurationUpdate["clientId"]>;
  displayName: string;
};

type DraftOwnerChoiceProps = {
  client: DraftClient | null;
  onChange: (client: DraftClient | null) => void;
};

/** The firm's own guideline files, or those of one client. */
const DraftOwnerChoice = ({ client, onChange }: DraftOwnerChoiceProps) => {
  const t = useTranslations();
  const firm = t("settings.organization.billingDrafts.firm");
  return (
    <SettingsRow
      control="fill"
      title={t("settings.organization.billingDrafts.files")}
    >
      <div className="w-56 max-w-full">
        <ContactPicker
          aria-label={t("settings.organization.billingDrafts.files")}
          choice={{
            chosen: client?.displayName ?? firm,
            standing: { label: firm, onSelect: () => onChange(null) },
          }}
          onSelect={(contact) =>
            onChange({
              id: toSafeId<"contact">(contact.id),
              displayName: contact.displayName,
            })
          }
        />
      </div>
    </SettingsRow>
  );
};

/** The way to the skills whose published files are the guideline files. */
const OpenSkillsLink = () => {
  const t = useTranslations("settings.organization.billingDrafts");
  return (
    <Button
      render={<Link search={{ kind: "skill" }} to="/knowledge/tools" />}
      size="sm"
      variant="ghost"
    >
      {t("openSkills")}
    </Button>
  );
};

const hasResultsOrFilter = (
  count: number | undefined,
  search: string,
  cursor: string | undefined,
) => (count ?? 0) > 0 || search.length > 0 || cursor !== undefined;

const useDraftStatus = (
  config: ReturnType<typeof useBillingDraftsQueries>["config"],
) => {
  const t = useTranslations();
  const ruleValue = useRuleValue();
  if (config.isError) {
    return t("common.unavailable");
  }
  return config.data
    ? ruleValue(config.data.mode === "enabled")
    : t("common.loading");
};

export const BillingDraftsCard = () => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [client, setClient] = useState<DraftClient | null>(null);
  const [savedSkillId, setSavedSkillId] = useState<
    KnowledgeFile["skillId"] | null
  >(null);
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const query = toSearchQuery(search);
  const [cursor, setCursor] = useState<string | undefined>();
  const {
    file: editing,
    open: setEditing,
    revision: editingRevision,
  } = useBillingDraftSession<KnowledgeFile>();
  const { config, files, editor } = useBillingDraftsQueries({
    activeOrganizationId,
    userId,
    clientId: client?.id,
    search: query,
    cursor,
    editingId: editing?.id,
    editingRevision,
  });
  // Names the opening of the editor it is about, so the next one starts clean.
  const [unsavedRevision, setUnsavedRevision] = useState<number | null>(null);
  const saveBillingDrafts = resourceMutation({
    mutation: "updateBillingDraftSettings",
    queryClient,
    scope: { type: "organization" },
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
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "organization-settings.billing-drafts.update",
    },
    mutationFn: saveBillingDrafts,
    saveOrder: SETTINGS_SAVE_ORDER.billingDrafts,
    errorToast: { title: t("errors.actionFailed") },
  });
  // The search stays while it narrows the list, so it can be cleared.
  const hasFilesToSearch = hasResultsOrFilter(
    files.data?.items.length,
    search,
    cursor,
  );
  const status = useDraftStatus(config);
  const card = (controls: ReactNode) => (
    <AIFirmRule
      title={t("settings.organization.billingDrafts.title")}
      detail={t("settings.organization.billingDrafts.description")}
      status={status}
    >
      <ul>
        {hasFilesToSearch && (
          <SettingsPanel>
            <OpenSkillsLink />
          </SettingsPanel>
        )}
        {controls}
        {editing && editor.data && (
          <BillingKnowledgeEditor
            key={editingRevision}
            canEdit={canEdit}
            initial={editor.data}
            file={editing}
            onClose={() => setEditing(null)}
            onUnsaved={(isUnsaved) =>
              setUnsavedRevision(isUnsaved ? editingRevision : null)
            }
            onSaved={() => {
              detached(
                queryClient.invalidateQueries({
                  queryKey: knowledgeKeys.skills.all(activeOrganizationId),
                }),
                "billing-drafts-card.invalidate-skill",
              );
              setSavedSkillId(editing.skillId);
              setEditing(null);
            }}
          />
        )}
        {savedSkillId !== null && !editing && (
          <BillingSkillPublishOffer
            hasUnsavedText={false}
            key={savedSkillId}
            onClose={() => setSavedSkillId(null)}
            skillId={savedSkillId}
          />
        )}
      </ul>
    </AIFirmRule>
  );
  if (config.isError) {
    return card(<SettingsFeedbackRow view={queryView(config)} />);
  }
  if (!config.data) {
    return card(<BillingDraftsControlsPending />);
  }
  const updating = mutation.isPending || config.isFetching;
  const isInScope = (file: { clientId: string | null }) =>
    file.clientId === (client?.id ?? null);
  const waitingFiles = config.data.unpublishedFiles.filter(isInScope);
  const attachedIds = [
    ...config.data.files.filter(isInScope),
    ...waitingFiles,
  ].map((file) => file.fileId);
  const toggleFile = (id: KnowledgeFile["id"], attach: boolean) => {
    let resourceIds = attachedIds.filter((attached) => attached !== id);
    if (attach) {
      resourceIds = client ? [...attachedIds, id] : [id];
    }
    mutation.mutate({
      ...(client ? { clientId: client.id } : {}),
      resourceIds,
    });
  };
  const editFile = (file: KnowledgeFile) => {
    if (!editor.data && editing?.id !== file.id) {
      setEditing(file);
    }
  };

  const nextCursor = files.data?.nextCursor;
  const switchIds = settingsRowIds(BILLING_DRAFTS_ROW_ID);
  const ledesIds = settingsRowIds(BILLING_LEDES_ROW_ID);
  const disabledReason = canEdit
    ? t("common.saving")
    : t("errors.api.forbidden");

  return card(
    <>
      {(files.isError || editor.isError) &&
        (files.isError ? (
          <SettingsFeedbackRow view={queryView(files)} />
        ) : (
          <SettingsFeedbackRow view={queryView(editor)} />
        ))}
      <BillingDraftsSwitchFrame>
        <Switch
          aria-describedby={switchIds.description}
          aria-labelledby={switchIds.label}
          checked={config.data.mode === "enabled"}
          disabled={!canEdit || updating}
          disabledReason={disabledReason}
          id={switchIds.control}
          onCheckedChange={(enabled) =>
            mutation.mutate({ mode: enabled ? "enabled" : "disabled" })
          }
        />
      </BillingDraftsSwitchFrame>
      <DraftOwnerChoice client={client} onChange={setClient} />
      {client && (
        <SettingsRow
          id={BILLING_LEDES_ROW_ID}
          interaction="label"
          title={t("settings.organization.billingDrafts.ledes")}
        >
          <Switch
            aria-labelledby={ledesIds.label}
            checked={config.data.timeBillingFormat === "ledes"}
            onCheckedChange={(enabled) =>
              mutation.mutate({
                clientId: client.id,
                timeBillingFormat: enabled ? "ledes" : "categories",
              })
            }
            disabled={!canEdit || updating}
            disabledReason={disabledReason}
            id={ledesIds.control}
          />
        </SettingsRow>
      )}
      {waitingFiles.map((waiting) => {
        const file = {
          id: waiting.fileId,
          path: waiting.fileName,
          skillId: waiting.skillId,
          skillName: waiting.skillName,
        };
        return (
          <BillingKnowledgeFileRow
            key={file.id}
            attached
            canEdit={canEdit}
            file={file}
            mutationPending={updating}
            editingPath={editor.data && editing?.path}
            onEdit={() => editFile(file)}
            onToggle={(attach) => toggleFile(file.id, attach)}
          />
        );
      })}
      {[...new Set(waitingFiles.map(({ skillId }) => skillId))].map(
        (skillId) => (
          <BillingSkillPublishOffer
            hasUnsavedText={
              editing?.skillId === skillId &&
              unsavedRevision === editingRevision
            }
            key={skillId}
            skillId={skillId}
          />
        ),
      )}
      {hasFilesToSearch && (
        <SettingsPanel>
          <SearchField
            aria-label={t("common.search")}
            ref={searchFieldRef}
            value={search}
            onValueChange={(value) => {
              setSearch(value);
              setCursor(undefined);
            }}
            clearLabel={t("common.reset")}
            placeholder={t("common.search")}
          />
        </SettingsPanel>
      )}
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
          mutationPending={updating}
          editingPath={editor.data && editing?.path}
          onEdit={() => editFile(file)}
          onToggle={(attach) => toggleFile(file.id, attach)}
        />
      ))}
      {!files.isPending && !files.isError && files.data.items.length === 0 && (
        <CollectionEmpty
          filters={null}
          layout="list"
          noRecords={
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span>{t("settings.organization.billingDrafts.filesEmpty")}</span>
              <span className="ms-auto">
                <OpenSkillsLink />
              </span>
            </div>
          }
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
      {(cursor !== undefined || nextCursor) && (
        <SettingsPanel>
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
        </SettingsPanel>
      )}
    </>,
  );
};
type BillingKnowledgeFileRowProps = {
  attached: boolean;
  canEdit: boolean;
  file: KnowledgeFile;
  mutationPending: boolean;
  editingPath: string | undefined;
  onEdit: () => void;
  onToggle: (attach: boolean) => void;
};

const BillingKnowledgeFileRow = ({
  attached,
  canEdit,
  file,
  mutationPending,
  editingPath,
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
        disabled={!canEdit || editingPath !== undefined}
        disabledReason={
          canEdit && editingPath !== undefined ? (
            <>
              {t("common.editing")} <BidiText>{editingPath}</BidiText>
            </>
          ) : (
            disabledReason
          )
        }
        onClick={onEdit}
      >
        {t("common.edit")}
      </Button>
    </ListItem>
  );
};

type BillingKnowledgeEditorProps = {
  canEdit: boolean;
  initial: { path: string; content: string; copyVersion: string };
  file: KnowledgeFile;
  onClose: () => void;
  onSaved: () => void;
  /** Told whether the text differs from the file that was opened. */
  onUnsaved: (isUnsaved: boolean) => void;
};

const BillingKnowledgeEditor = ({
  canEdit,
  initial,
  file,
  onClose,
  onSaved,
  onUnsaved,
}: BillingKnowledgeEditorProps) => {
  const snapshot = useBillingDraftSnapshot(initial);
  const [content, setContent] = useState(snapshot.content);
  const blocker = useUnsavedWork({
    guard: "confirm-navigation",
    isDirty: content !== snapshot.content,
    surface: "skill-editor",
  });
  const editorHandle = useRef<MarkdownHybridEditorHandle>(null);
  const t = useTranslations();
  const flight = useSingleFlight();
  const [editorRevision, setEditorRevision] = useState(0);
  const queryClient = useQueryClient();
  const { owner } = useSkillText(file.skillId);
  const readAgain = useReadSkillAgain(file.skillId);
  const saveFile = resourceMutation({
    mutation: "updateSkillResource",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      expectedCopyVersion: base,
      skillId,
      ...update
    }: KnowledgeSave) => {
      // Text of the skill typed elsewhere in this window goes first. This
      // editor has not shown it, so its own save starts from what it opened
      // and is refused when anything was written since.
      await owner.settle();
      const saved = await owner.write(
        async (expectedCopyVersion) =>
          await invokeCapability("skills.resources.update", async (request) =>
            unwrapApiResponse(
              await api
                .skills({ skillId })
                .resources.patch({ ...update, expectedCopyVersion }, request),
            ),
          ),
        { base, exact: true, replaced: [update.path] },
      );
      if (hasOpenSkillTabs(skillId)) {
        await readAgain();
      }
      return saved;
    },
  });
  const save = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "skills.resources.update",
    },
    mutationFn: saveFile,
    saveOrder: SETTINGS_SAVE_ORDER.billingDrafts,
    errorToast: { title: t("errors.actionFailed") },
    onSuccess: onSaved,
    onError: () => setEditorRevision((revision) => revision + 1),
  });
  const [leaving, setLeaving] = useState<"no" | "asked">("no");
  const cancel = () => {
    if (flight.isPending()) {
      return;
    }
    if (content === snapshot.content) {
      onClose();
    } else {
      setLeaving("asked");
    }
  };
  const submit = () => {
    detached(
      flight.runSettled((onSettled) => {
        const editor =
          editorHandle.current ??
          panic("Knowledge editor save requires a mounted editor");
        const source = editor.captureForSave();
        setContent(source);
        save.mutate(
          {
            skillId: file.skillId,
            path: snapshot.path,
            content: source,
            expectedCopyVersion: snapshot.copyVersion,
          },
          { onSettled },
        );
      }),
      "billing-drafts-card.save",
    );
  };
  return (
    <SettingsPanel>
      <BlockingFields pending={flight.pending}>
        <UnsavedWorkDialog
          blocker={
            leaving === "asked"
              ? {
                  status: "blocked",
                  proceed: onClose,
                  reset: () => setLeaving("no"),
                }
              : blocker
          }
        />
        <div className="flex flex-col gap-3">
          <span className="text-sm font-medium">
            <BidiText>{snapshot.path}</BidiText>
          </span>
          <p className="text-muted-foreground text-xs">
            {t("knowledge.agentSkills.publishing.billingSaveNote")}{" "}
            <Link
              className="underline"
              params={{ skillId: file.skillId }}
              to="/knowledge/tools/skills/$skillId"
            >
              {t("inbox.lawChange.openSkill")}
            </Link>
          </p>
          <MarkdownHybridEditor
            ref={editorHandle}
            key={editorRevision}
            markdown={content}
            onMarkdownChange={(next) => {
              setContent(next);
              onUnsaved(next !== snapshot.content);
            }}
            changeEmission="immediate"
            readOnly={!canEdit || flight.pending}
            allowsImageSource={isSafeMarkdownPreviewImageSrc}
            label={t("markdownEditor.rawLabel")}
            onOpenLink={openIsolatedWindow}
          />
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={cancel}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              disabled={!canEdit || flight.pending}
              disabledReason={
                canEdit ? t("common.saving") : t("errors.api.forbidden")
              }
              onClick={submit}
            >
              {t("common.save")}
            </Button>
          </div>
        </div>
      </BlockingFields>
    </SettingsPanel>
  );
};
