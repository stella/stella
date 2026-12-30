import { useState, useTransition } from "react";

import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import {
  BookmarkIcon,
  BookmarkPlusIcon,
  PencilIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { MenuSection } from "@stll/ui/menu-section";
import type { OverlayLayer } from "@stll/ui/overlay-layer";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";

import {
  canSaveSearch,
  savedSearchKeys,
  shouldShowSavedSearchList,
  toSavedSearchCriteria,
} from "@/components/saved-searches.logic";
import type { SavedSearchOwner } from "@/components/saved-searches.logic";
import type { SearchFilters } from "@/components/search-filters.logic";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const SAVED_SEARCHES_PAGE_SIZE = 25;
const SAVED_SEARCH_NAME_MAX_LENGTH = 256;

type SavedSearchPage = NonNullable<
  Awaited<ReturnType<(typeof api)["saved-searches"]["get"]>>["data"]
>;
type SavedSearch = SavedSearchPage["items"][number];

type SavedSearchDialog =
  | { type: "closed" }
  | { type: "create"; name: string }
  | { type: "rename"; name: string; search: SavedSearch }
  | { type: "delete"; search: SavedSearch };

type SavedSearchesProps = {
  filters: SearchFilters;
  isOpen: boolean;
  query: string;
  onApply: (criteria: SavedSearch["criteria"]) => void;
  overlayLayer?: OverlayLayer;
  showList?: boolean;
  showTrigger?: boolean;
};

type SavedSearchNameDialogProps = {
  dialog: Extract<SavedSearchDialog, { type: "create" | "rename" }> | null;
  isSaving: boolean;
  isConflict: boolean;
  layer: OverlayLayer;
  onClose: () => void;
  onSave: () => void;
  onNameChange: (name: string) => void;
  onReload: () => void;
};

type SavedSearchDisabledReasonOptions = {
  isSaving: boolean;
  name: string;
  t: (
    key:
      | "common.saving"
      | "search.savedSearchEnterName"
      | "search.savedSearchNameConflict",
  ) => string;
};

const savedSearchDisabledReason = ({
  isSaving,
  name,
  t,
}: SavedSearchDisabledReasonOptions) => {
  if (isSaving) {
    return t("common.saving");
  }
  if (!name.trim()) {
    return t("search.savedSearchEnterName");
  }
  return t("search.savedSearchNameConflict");
};

const SavedSearchNameDialog = ({
  dialog,
  isSaving,
  isConflict,
  layer,
  onClose,
  onSave,
  onNameChange,
  onReload,
}: SavedSearchNameDialogProps) => {
  const t = useTranslations();
  const name = dialog === null ? "" : dialog.name;
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !isSaving) {
          onClose();
        }
      }}
      open={dialog !== null}
    >
      <DialogPopup layer={layer}>
        <DialogFormState
          dirty={
            dialog?.type === "create"
              ? dialog.name !== ""
              : dialog?.type === "rename" && dialog.name !== dialog.search.name
          }
        />
        <DialogHeader>
          <DialogTitle>
            {dialog?.type === "rename"
              ? t("search.renameSearchTitle")
              : t("search.saveSearchTitle")}
          </DialogTitle>
        </DialogHeader>
        <Form
          layout="sections"
          onSubmit={(event) => {
            event.preventDefault();
            onSave();
          }}
        >
          <div className="px-6 pb-6">
            {dialog?.type === "rename" && isConflict && (
              <p className="text-destructive mb-2 text-sm" role="alert">
                {t("errors.apiCodes.versionConflict")}
              </p>
            )}
            {dialog?.type === "rename" && (
              <p className="text-muted-foreground mb-2 text-sm">
                {t("common.name")}: <BidiText>{dialog.search.name}</BidiText>
              </p>
            )}
            <Label className="sr-only" htmlFor="saved-search-name">
              {t("common.name")}
            </Label>
            <Input
              autoFocus
              dir={contentDir(name)}
              disabled={isSaving}
              id="saved-search-name"
              maxLength={SAVED_SEARCH_NAME_MAX_LENGTH}
              onChange={(event) => onNameChange(event.target.value)}
              placeholder={t("search.saveSearchNamePlaceholder")}
              value={name}
            />
          </div>
          <DialogFooter>
            <DecisionBar
              footer
              others={[
                dialog?.type === "rename" && isConflict && (
                  <Button
                    key="reload"
                    className="min-h-11"
                    disabled={isSaving}
                    disabledReason={t("common.saving")}
                    onClick={onReload}
                    type="button"
                    variant="outline"
                  >
                    {t("common.reload")}
                  </Button>
                ),
                <Button
                  key="cancel"
                  className="min-h-11"
                  disabled={isSaving}
                  disabledReason={t("common.saving")}
                  onClick={onClose}
                  type="button"
                  variant="outline"
                >
                  {t("common.cancel")}
                </Button>,
              ]}
              main={
                <Button
                  className="min-h-11"
                  disabled={
                    !name.trim() ||
                    isSaving ||
                    (dialog?.type === "rename" && isConflict)
                  }
                  disabledReason={savedSearchDisabledReason({
                    isSaving,
                    name,
                    t,
                  })}
                  type="submit"
                >
                  {isSaving && (
                    <Loader
                      className="size-4"
                      label={t("common.loading")}
                      size="sm"
                    />
                  )}
                  {t("common.save")}
                </Button>
              }
            />
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

const savedSearchesOptions = ({ organizationId, userId }: SavedSearchOwner) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: savedSearchKeys.list({ organizationId, userId }),
      queryFn: async ({ pageParam, signal }) => {
        const response = await api["saved-searches"].get({
          query: {
            limit: SAVED_SEARCHES_PAGE_SIZE,
            ...(pageParam !== undefined && { cursor: pageParam }),
          },
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.SAVED_SEARCH],
      scope: { type: "organization", organizationId, userId },
    },
  );

const SavedSearches = ({
  filters,
  isOpen,
  query,
  onApply,
  overlayLayer = "default",
  showList = true,
  showTrigger = true,
}: SavedSearchesProps) => {
  const analytics = useAnalytics();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const t = useTranslations();
  const [dialog, setDialog] = useState<SavedSearchDialog>({ type: "closed" });

  const savedSearchQueryKey = savedSearchKeys.list({
    organizationId: activeOrganizationId,
    userId,
  });
  const hasActiveCriteria = canSaveSearch({ filters, query });

  const savedSearchesQuery = useInfiniteQuery({
    ...savedSearchesOptions({ organizationId: activeOrganizationId, userId }),
    enabled: isOpen,
  });

  const onMutationSuccess = async () => {
    setDialog({ type: "closed" });
    await queryClient.invalidateQueries({ queryKey: savedSearchQueryKey });
  };
  const onMutationError = (
    error: unknown,
    operation: "create" | "rename" | "delete",
  ) => {
    analytics.captureError(error, {
      fingerprintKey: "SavedSearches.onMutationError:failure",
      scope: { type: "handler", handlerId: `saved-search.${operation}` },
    });
    notifyUserError(error, t("common.somethingWentWrong"));
  };

  const submitIntent = useIdempotentSubmit();
  const createMutation = useMutation({
    mutationFn: async (name: string) => {
      const criteria = toSavedSearchCriteria({ filters, query });
      const { time, workspaceIds, ...requiredCriteria } = criteria;
      return unwrapApiResponse(
        await submitIntent.run({
          operation: "saved-searches.create",
          body: {
            name,
            criteria: {
              ...requiredCriteria,
              workspaceIds: workspaceIds.map((workspaceId) =>
                toSafeId<"workspace">(workspaceId),
              ),
              ...(time !== undefined && { time }),
            },
          },
          send: async (creationPayload, replay) =>
            api["saved-searches"].post(creationPayload, replay),
        }),
      );
    },
    onSuccess: onMutationSuccess,
    onError: (error) => onMutationError(error, "create"),
  });

  const renameMutation = useMutation({
    mutationFn: async ({
      name,
      savedSearchId,
      expectedUpdatedAt,
    }: {
      name: string;
      savedSearchId: SavedSearch["id"];
      expectedUpdatedAt: SavedSearch["updatedAt"];
    }) =>
      unwrapApiResponse(
        await api["saved-searches"]({ savedSearchId }).patch({
          name,
          expectedUpdatedAt,
        }),
      ),
    onSuccess: onMutationSuccess,
    onError: (error) => onMutationError(error, "rename"),
  });

  const [isReloading, startReloadTransition] = useTransition();
  const reloadSavedSearch = () => {
    if (dialog.type !== "rename") {
      return;
    }
    const snapshot = dialog;
    startReloadTransition(async () => {
      const loaded = await Result.tryPromise(async () =>
        unwrapApiResponse(
          await api["saved-searches"]({
            savedSearchId: snapshot.search.id,
          }).get(),
        ),
      );
      if (loaded.isErr()) {
        onMutationError(loaded.error.cause, "rename");
        return;
      }
      setDialog((current) =>
        current === snapshot
          ? { type: "rename", name: snapshot.name, search: loaded.value }
          : current,
      );
      renameMutation.reset();
    });
  };

  const deleteMutation = useMutation({
    mutationFn: async (savedSearchId: SavedSearch["id"]) =>
      unwrapApiResponse(
        await api["saved-searches"]({ savedSearchId }).delete(),
      ),
    onSuccess: onMutationSuccess,
    onError: (error) => onMutationError(error, "delete"),
  });

  const savedSearches = savedSearchesQuery.data?.pages.flatMap(
    (page) => page.items,
  );
  const shouldShowList =
    showList &&
    shouldShowSavedSearchList({
      itemCount: savedSearches?.length ?? 0,
      status: savedSearchesQuery.status,
    });
  const savedSearchesError = savedSearchesQuery.error;
  useExternalSyncEffect(() => {
    if (!showList || !savedSearchesError) {
      return;
    }
    analytics.captureError(savedSearchesError, {
      fingerprintKey: "SavedSearches:savedSearchesError",
      scope: { type: "handler", handlerId: "SavedSearches:savedSearchesError" },
    });
  }, [analytics, savedSearchesError, showList]);
  const isSaving =
    createMutation.isPending || renameMutation.isPending || isReloading;
  const isRenameConflict =
    APIError.is(renameMutation.error) &&
    renameMutation.error.code === API_VERSION_CONFLICT_ERROR_CODE;
  const isMutatingSavedSearch = isSaving || deleteMutation.isPending;
  const dialogName =
    dialog.type === "create" || dialog.type === "rename" ? dialog.name : "";

  const updateDialogName = (name: string) => {
    setDialog((current) => {
      if (current.type === "create") {
        return { type: "create", name };
      }
      if (current.type === "rename") {
        return { type: "rename", name, search: current.search };
      }
      return current;
    });
  };

  const saveName = () => {
    const name = dialogName.trim();
    if (!name) {
      return;
    }
    if (dialog.type === "create") {
      createMutation.mutate(name);
      return;
    }
    if (dialog.type === "rename") {
      if (isRenameConflict) {
        return;
      }
      renameMutation.mutate({
        name,
        savedSearchId: dialog.search.id,
        expectedUpdatedAt: dialog.search.updatedAt,
      });
    }
  };

  return (
    <>
      {showTrigger && (
        <Button
          aria-label={t("search.saveSearch")}
          className="w-full"
          disabled={!hasActiveCriteria || isMutatingSavedSearch}
          disabledReason={
            isMutatingSavedSearch
              ? t("search.savedSearchUpdating")
              : t("search.savedSearchAddCriteria")
          }
          onClick={() => setDialog({ type: "create", name: "" })}
          size="row"
          title={t("search.saveSearch")}
          variant="ghost"
        >
          <BookmarkPlusIcon className="size-4" />
          {t("search.saveSearch")}
        </Button>
      )}

      {shouldShowList && (
        <MenuSection title={t("search.savedSearches")}>
          {savedSearchesQuery.isPending && (
            <div className="flex h-11 items-center px-2">
              <Loader
                className="size-4"
                label={t("common.loading")}
                size="sm"
              />
            </div>
          )}
          {savedSearchesQuery.isError && (
            <Button
              onClick={() => {
                detached(
                  savedSearchesQuery.refetch(),
                  "saved-searches.refetch",
                );
              }}
              size="row"
              variant="ghost"
            >
              {t("common.retry")}
            </Button>
          )}
          {savedSearches?.map((savedSearch) => (
            <div className="flex min-w-0 items-center" key={savedSearch.id}>
              <Button
                className="w-auto flex-1"
                data-search-empty-row=""
                onClick={() => onApply(savedSearch.criteria)}
                size="row"
                variant="ghost"
              >
                <BookmarkIcon className="text-muted-foreground size-4 shrink-0" />
                <TruncatedText render={<BidiText as="span" />}>
                  {savedSearch.name}
                </TruncatedText>
              </Button>
              <Button
                aria-label={t("common.rename")}
                className="size-11 shrink-0"
                disabled={isMutatingSavedSearch}
                disabledReason={t("search.savedSearchUpdating")}
                onClick={() => {
                  renameMutation.reset();
                  setDialog({
                    type: "rename",
                    name: savedSearch.name,
                    search: savedSearch,
                  });
                }}
                size="icon"
                title={t("common.rename")}
                variant="ghost"
              >
                <PencilIcon className="size-4" />
              </Button>
              <Button
                aria-label={t("common.delete")}
                className="size-11 shrink-0"
                disabled={isMutatingSavedSearch}
                disabledReason={t("search.savedSearchUpdating")}
                onClick={() =>
                  setDialog({ type: "delete", search: savedSearch })
                }
                size="icon"
                title={t("common.delete")}
                variant="ghost"
              >
                <Trash2Icon className="size-4" />
              </Button>
            </div>
          ))}
          {savedSearchesQuery.hasNextPage && (
            <Button
              className="h-11 w-full"
              disabled={savedSearchesQuery.isFetchingNextPage}
              disabledReason={t("caseLaw.loadingMore")}
              onClick={() => {
                detached(
                  savedSearchesQuery.fetchNextPage(),
                  "saved-searches.fetch-next-page",
                );
              }}
              variant="ghost"
            >
              {savedSearchesQuery.isFetchingNextPage && (
                <Loader size="sm" variant="decorative" />
              )}
              {savedSearchesQuery.isFetchingNextPage
                ? t("common.loading")
                : t("common.loadMore")}
            </Button>
          )}
        </MenuSection>
      )}

      <SavedSearchNameDialog
        dialog={
          dialog.type === "create" || dialog.type === "rename" ? dialog : null
        }
        isSaving={isSaving}
        isConflict={isRenameConflict}
        layer={overlayLayer}
        onClose={() => setDialog({ type: "closed" })}
        onSave={saveName}
        onNameChange={updateDialogName}
        onReload={reloadSavedSearch}
      />

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) {
            setDialog({ type: "closed" });
          }
        }}
        open={dialog.type === "delete"}
      >
        <AlertDialogPopup layer={overlayLayer}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("search.deleteSearchTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {dialog.type === "delete" &&
                t.rich("search.deleteSearchDescription", {
                  bdi: (chunks) => <BidiText>{chunks}</BidiText>,
                  name: dialog.search.name,
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose
                  disabled={deleteMutation.isPending}
                  render={
                    <Button
                      className="min-h-11"
                      disabled={deleteMutation.isPending}
                      disabledReason={t("common.deleting")}
                      variant="outline"
                    />
                  }
                >
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  className="min-h-11"
                  disabled={deleteMutation.isPending}
                  disabledReason={t("common.deleting")}
                  onClick={() => {
                    if (dialog.type === "delete") {
                      deleteMutation.mutate(dialog.search.id);
                    }
                  }}
                  variant="destructive"
                >
                  {deleteMutation.isPending && (
                    <Loader
                      className="size-4"
                      label={t("common.loading")}
                      size="sm"
                    />
                  )}
                  {t("common.delete")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
};

/** Editing state and outstanding actions belong to one authenticated owner. */
const SavedSearchesOwnerBoundary = (props: SavedSearchesProps) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  return (
    <SavedSearches
      key={JSON.stringify([activeOrganizationId, userId])}
      {...props}
    />
  );
};

export { SavedSearchesOwnerBoundary as SavedSearches };
