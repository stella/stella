import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useMatch } from "@tanstack/react-router";
import type { ResolveParams } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { resolveReferenceEdit } from "@stll/api-contract/matter-reference-edit";
import { BidiText, stripDirectionalControls } from "@stll/ui/bidi-text";
import { BreadcrumbItem, BreadcrumbSeparator } from "@stll/ui/breadcrumb";
import { Button } from "@stll/ui/button";
import { useIsMounted } from "@stll/ui/effects";
import { ContextMenuSurface } from "@stll/ui/entity-actions";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { MatterIcon } from "@stll/ui/matter-icon";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { MatterSwitcher } from "@/components/breadcrumbs/matter-switcher";
import { NameWithSwitcher } from "@/components/breadcrumbs/name-with-switcher";
import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { TrailLink } from "@/components/breadcrumbs/shared";
import { MatterNumberHint } from "@/components/matter-number-hint";
import {
  MatterColorContextPicker,
  MatterColorPicker,
} from "@/components/workspaces/matter-color-picker";
import { ReferenceChangeConfirmation } from "@/components/workspaces/reference-change-confirmation";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { detached } from "@/lib/detached";
import { useMatterNumberingEnabled } from "@/lib/organization/use-matter-numbering";
import { queryView } from "@/lib/query-view.logic";
import { useUpdateWorkspace } from "@/lib/workspaces/mutations";
import { workspaceOptions } from "@/lib/workspaces/queries";
import { useReferenceConflictMessage } from "@/lib/workspaces/use-reference-conflict-message";
import { useConfigStore } from "@/stores/config-store";

/** Gives way after its client, down to its icon, a letter and its switcher. */
const MATTER_CRUMB_CLASS = "min-w-14 shrink";

type ShowReferenceError = (message: string) => boolean;

type ReferenceConfirmation =
  | { status: "closed" }
  | {
      status: "confirming";
      newReference: string;
      setError: ShowReferenceError;
    };

type WorkspaceBreadcrumbProps = ResolveParams<"/workspaces/$workspaceId">;

/** One per matter: an edit, and what a refusal shows of it, stays with its own. */
export const WorkspaceBreadcrumb = ({
  workspaceId,
}: WorkspaceBreadcrumbProps) => (
  <MatterBreadcrumb key={workspaceId} workspaceId={workspaceId} />
);

const MatterBreadcrumb = ({ workspaceId }: WorkspaceBreadcrumbProps) => {
  const t = useTranslations();
  const match = useMatch({
    from: "/_protected/workspaces/$workspaceId/",
    shouldThrow: false,
  });
  const [refInputEl, setRefInputEl] = useState<HTMLInputElement | null>(null);
  const workspaceQuery = useQuery(workspaceOptions(workspaceId));
  const workspaceView = queryView(workspaceQuery);
  const cachedWorkspace =
    workspaceView.type === "items" ? workspaceView.items : undefined;
  const updateMattersConfig = useConfigStore((s) => s.updateMatters);
  const showMatterNumber = useMatterNumberingEnabled();
  const isMounted = useIsMounted();
  const referenceConflictMessage = useReferenceConflictMessage();
  // The edit whose reference is on its way; its field takes a conflict.
  const sentReferenceRef = useRef<{
    showError: ShowReferenceError;
    value: string;
  } | null>(null);
  const updateWorkspace = useUpdateWorkspace(({ error, update }) => {
    const sent = sentReferenceRef.current;
    if (
      update.type !== "reference" ||
      sent?.value !== update.value ||
      !isMounted()
    ) {
      return false;
    }
    const conflict = referenceConflictMessage(error, update.value);
    if (conflict === null || !sent.showError(conflict)) {
      return false;
    }
    refInputEl?.focus();
    return true;
  });
  const saveReference = (value: string, showError: ShowReferenceError) => {
    sentReferenceRef.current = { showError, value };
    updateWorkspace.mutate({
      workspaceId,
      update: { type: "reference", value },
    });
  };
  const [referenceConfirmation, setReferenceConfirmation] =
    useState<ReferenceConfirmation>({
      status: "closed",
    });

  const nameRename = useInlineRename({
    initial: cachedWorkspace?.name ?? "",
    onCommit: (value) => {
      updateWorkspace.mutate({
        workspaceId,
        update: { type: "name", value },
      });
    },
  });

  const refRename = useInlineRename({
    initial: cachedWorkspace?.reference ?? "",
    onCommit: (value, { setError }) => {
      if (!cachedWorkspace) {
        return;
      }
      const edit = resolveReferenceEdit({
        currentReference: cachedWorkspace.reference,
        nextReference: value,
        stampedVersionCount: cachedWorkspace.stampedVersionCount,
      });
      switch (edit.type) {
        case "discard":
          refRename.cancel();
          return;
        case "confirm":
          setReferenceConfirmation({
            status: "confirming",
            newReference: edit.reference,
            setError,
          });
          return;
        case "save":
          saveReference(edit.reference, setError);
          return;
        default:
          edit satisfies never;
          panic(`Unhandled reference edit: ${String(edit)}`);
      }
    },
  });

  const cancelReferenceChange = () => {
    setReferenceConfirmation({ status: "closed" });
    refRename.cancel();
  };

  const confirmReferenceChange = () => {
    if (referenceConfirmation.status !== "confirming") {
      return;
    }
    const { newReference, setError } = referenceConfirmation;
    setReferenceConfirmation({ status: "closed" });
    saveReference(newReference, setError);
  };

  if (workspaceView.type !== "items") {
    return <BreadcrumbQueryContent view={workspaceView} />;
  }
  const workspace = workspaceView.items;

  // Also a `title`, which the browser shows outside any isolating element.
  const displayName = stripDirectionalControls(workspace.name);

  const startEditingName = () => {
    nameRename.startEditing(displayName);
  };

  const isEditing = nameRename.state.mode === "edit";
  const nameValue =
    nameRename.state.mode === "edit" ? nameRename.state.draft : "";
  const isEditingRef = refRename.state.mode === "edit";
  const refDraft = refRename.state.mode === "edit" ? refRename.state.draft : "";
  const refError =
    refRename.state.mode === "edit" ? (refRename.state.error ?? "") : "";

  const changeColorLabel = t("common.changeColor");

  const colorPicker = match ? (
    // Held to the breadcrumb's glyph scale so the trail does not grow a
    // taller row.
    <MatterColorPicker
      className="size-5 sm:size-5"
      label={changeColorLabel}
      matter={workspace}
    >
      <MatterIcon className="size-3.5 shrink-0" matter={workspace} />
    </MatterColorPicker>
  ) : (
    <MatterIcon className="size-3.5 shrink-0" matter={workspace} />
  );

  const { client } = workspace;
  const clientSegment = client ? (
    <>
      <BreadcrumbItem className="min-w-8 shrink-20">
        <TrailLink
          isParent
          className="hover:text-foreground min-w-0"
          onClick={() => {
            // Clear active filters and group by client so the full grouped
            // list is shown; the route then scrolls to and flashes this
            // company's group on arrival. `filters` is the applied state
            // (clientFilter has no readers).
            updateMattersConfig({ groupBy: "client", filters: {} });
          }}
          search={{ focusClient: client.id }}
          to="/workspaces"
        >
          <TruncatedText render={<BidiText />}>
            {client.displayName}
          </TruncatedText>
        </TrailLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator className="shrink-0" />
    </>
  ) : (
    <>
      <BreadcrumbItem className="min-w-8 shrink-20">
        <TrailLink
          isParent
          className="hover:text-foreground text-muted-foreground min-w-0"
          onClick={() => {
            updateMattersConfig({ clientFilter: null });
          }}
          to="/workspaces"
        >
          <TruncatedText>{t("workspaces.parties.personalLabel")}</TruncatedText>
        </TrailLink>
      </BreadcrumbItem>
      <BreadcrumbSeparator className="shrink-0" />
    </>
  );

  const referenceSegment = (() => {
    if (isEditingRef) {
      return (
        <InlineRenameInput
          aria-label={t("workspaces.reference")}
          className="text-sm"
          onCommit={() => {
            detached(refRename.commit(), "workspace-breadcrumb.commit");
          }}
          onValueChange={refRename.setDraft}
          onCancel={refRename.cancel}
          placeholder={t("workspaces.referencePlaceholder")}
          ref={setRefInputEl}
          value={refDraft}
        />
      );
    }
    if (showMatterNumber && workspace.reference) {
      return (
        <Button
          className="flex min-w-0 cursor-text"
          onClick={() => refRename.startEditing(workspace.reference)}
          variant="plain"
        >
          <TruncatedText className="text-foreground-muted hover:text-muted-foreground text-sm whitespace-pre">
            {workspace.reference}
          </TruncatedText>
        </Button>
      );
    }
    return null;
  })();

  const referenceHint = (
    <MatterNumberHint
      anchor={refInputEl}
      error={refError}
      open={isEditingRef}
      value={refDraft}
      variant="popover"
    />
  );
  const referenceConfirmationDialog =
    referenceConfirmation.status === "confirming" ? (
      <ReferenceChangeConfirmation
        newReference={referenceConfirmation.newReference}
        oldReference={workspace.reference}
        onCancel={cancelReferenceChange}
        onConfirm={confirmReferenceChange}
        stampedVersionCount={workspace.stampedVersionCount}
      />
    ) : null;

  if (!match) {
    return (
      <>
        <BreadcrumbQueryContent view={workspaceView} />
        {clientSegment}
        <BreadcrumbItem className={cn("group/crumb", MATTER_CRUMB_CLASS)}>
          {(() => {
            if (isEditing) {
              return (
                <>
                  <MatterColorContextPicker
                    className="pointer-coarse:size-6"
                    label={changeColorLabel}
                    matter={workspace}
                  >
                    <MatterIcon className="size-3.5" matter={workspace} />
                  </MatterColorContextPicker>
                  <InlineRenameInput
                    aria-label={t("workspaces.create.matterName")}
                    className="text-sm font-semibold"
                    disabled={updateWorkspace.isPending}
                    maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                    onCommit={() => {
                      detached(
                        nameRename.commit(),
                        "workspace-breadcrumb.commit",
                      );
                    }}
                    onValueChange={nameRename.setDraft}
                    onCancel={nameRename.cancel}
                    value={nameValue}
                  />
                </>
              );
            }
            return (
              <>
                <MatterColorContextPicker
                  className="pointer-coarse:size-6"
                  label={changeColorLabel}
                  matter={workspace}
                >
                  <MatterIcon className="size-3.5" matter={workspace} />
                </MatterColorContextPicker>
                <NameWithSwitcher
                  switcher={
                    isEditingRef ? null : (
                      <MatterSwitcher matter={workspace} revealOnHover />
                    )
                  }
                >
                  <ContextMenuSurface
                    onOpenContextMenu={() => startEditingName()}
                    preserveNativeTargets={false}
                  >
                    <TrailLink
                      className="hover:text-foreground inline-flex max-w-80 min-w-0 items-center gap-1.5 pointer-coarse:min-h-6 pointer-coarse:min-w-6"
                      params={{
                        workspaceId,
                      }}
                      to="/workspaces/$workspaceId"
                    >
                      <TruncatedText
                        className="shrink-999 whitespace-pre"
                        render={<BidiText as="span" />}
                      >
                        {displayName}
                      </TruncatedText>
                      {showMatterNumber &&
                      workspace.reference &&
                      !isEditingRef ? (
                        <ContextMenuSurface
                          onOpenContextMenu={() =>
                            refRename.startEditing(workspace.reference)
                          }
                          preserveNativeTargets={false}
                        >
                          <span className="text-foreground-muted flex min-w-0 text-sm">
                            <TruncatedText className="whitespace-pre">
                              {workspace.reference}
                            </TruncatedText>
                          </span>
                        </ContextMenuSurface>
                      ) : null}
                    </TrailLink>
                  </ContextMenuSurface>
                </NameWithSwitcher>
              </>
            );
          })()}
          {isEditingRef ? referenceSegment : null}
          {referenceHint}
          {referenceConfirmationDialog}
        </BreadcrumbItem>
      </>
    );
  }

  if (isEditing) {
    return (
      <>
        <BreadcrumbQueryContent view={workspaceView} />
        {clientSegment}
        <BreadcrumbItem className="shrink-0">
          {colorPicker}
          <InlineRenameInput
            aria-label={t("workspaces.create.matterName")}
            className="text-sm font-semibold"
            disabled={updateWorkspace.isPending}
            maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
            onCommit={() => {
              detached(nameRename.commit(), "workspace-breadcrumb.commit");
            }}
            onValueChange={nameRename.setDraft}
            onCancel={nameRename.cancel}
            value={nameValue}
          />
          {referenceSegment}
          {referenceHint}
          {referenceConfirmationDialog}
        </BreadcrumbItem>
      </>
    );
  }

  return (
    <>
      <BreadcrumbQueryContent view={workspaceView} />
      {clientSegment}
      <BreadcrumbItem className={MATTER_CRUMB_CLASS}>
        {colorPicker}
        <NameWithSwitcher
          switcher={isEditingRef ? null : <MatterSwitcher matter={workspace} />}
        >
          {/* The number gives up its room only once the name has none left. */}
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ContextMenuSurface
              onOpenContextMenu={() => startEditingName()}
              preserveNativeTargets={false}
            >
              <TrailLink
                className="hover:text-foreground inline-flex max-w-80 min-w-0 shrink-999 items-center pointer-coarse:min-h-6 pointer-coarse:min-w-6"
                dir="auto"
                onClick={() => {
                  startEditingName();
                }}
                params={{ workspaceId }}
                to="/workspaces/$workspaceId"
              >
                <TruncatedText
                  className="whitespace-pre"
                  render={<BidiText as="span" />}
                >
                  {displayName}
                </TruncatedText>
              </TrailLink>
            </ContextMenuSurface>
            {referenceSegment}
          </span>
        </NameWithSwitcher>
        {referenceHint}
        {referenceConfirmationDialog}
      </BreadcrumbItem>
    </>
  );
};
