import { useId, useState } from "react";

import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { isolatedText } from "@stll/api-contract/display-name";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { Form } from "@stll/ui/form";
import { BookmarkIcon, BookmarkPlusIcon, Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { stringCursorSeed } from "@/lib/infinite-query";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  narrativeOneLine,
  SAVED_NARRATIVE_NAME_MAX_LENGTH,
  suggestNarrativeName,
} from "./saved-time-narratives.logic";

const PAGE_SIZE = 25;
export const savedTimeNarrativesKeys = {
  list: (organizationId: string, userId: string) => [
    "saved-time-narratives",
    organizationId,
    userId,
  ],
};

type SavedTimeNarrativesOwner = { organizationId: string; userId: string };

const savedTimeNarrativesOptions = ({
  organizationId,
  userId,
}: SavedTimeNarrativesOwner) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: savedTimeNarrativesKeys.list(organizationId, userId),
      queryFn: async ({ pageParam, signal }) =>
        unwrapApiResponse(
          await api["saved-time-narratives"].get({
            query: {
              limit: PAGE_SIZE,
              ...(pageParam !== undefined && { cursor: pageParam }),
            },
            fetch: { signal },
          }),
        ),
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.SAVED_TIME_NARRATIVE],
      scope: { type: "organization", organizationId, userId },
    },
  );

// The save popover opens on a suggested name, selected so the first keystroke
// replaces it the way a rename field does. `autoFocus` only places the caret.
// The ref callback runs when the input attaches, which is when the popup
// opens; it lives at module scope so its identity never changes, or React
// would re-run it on every render and re-select under the typist's caret.
const selectSuggestedName = (node: HTMLInputElement | null) => {
  node?.select();
};

type SavedNarrativePage = NonNullable<
  Awaited<ReturnType<(typeof api)["saved-time-narratives"]["get"]>>["data"]
>;
type SavedNarrative = SavedNarrativePage["items"][number];

type SavedTimeNarrativesProps = {
  narrative: string;
  narrativeLanguage: string | null;
  onSelect: (narrative: string, language: string | null) => void;
};

export const SavedTimeNarratives = ({
  narrative,
  narrativeLanguage,
  onSelect,
}: SavedTimeNarrativesProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const [isOpen, setIsOpen] = useState(false);
  const [deleting, setDeleting] = useState<SavedNarrative | null>(null);

  const savedQuery = useInfiniteQuery({
    ...savedTimeNarrativesOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
    enabled: isOpen,
  });

  const reportError = (error: Error) => {
    analytics.captureError(error, {
      fingerprintKey: "SavedTimeNarratives.reportError:failure",
      scope: {
        type: "handler",
        handlerId: "SavedTimeNarratives.reportError:failure",
      },
    });
    notifyUserError(error, t("common.somethingWentWrong"));
  };
  const remove = useResourceMutation({
    resource: {
      mutation: "deleteSavedTimeNarrative",
      scope: { type: "organization" },
    },
    mutationFn: async (id: SavedNarrative["id"]) =>
      await invokeCapability("saved-time-narratives.delete", async (request) =>
        unwrapApiResponse(
          await api["saved-time-narratives"]({ id }).delete(undefined, request),
        ),
      ),
    onSuccess: () => setDeleting(null),
    onError: reportError,
  });

  const items = savedQuery.data
    ? savedQuery.data.pages.flatMap((page) => page.items)
    : [];

  return (
    <>
      <Popover onOpenChange={setIsOpen} open={isOpen}>
        <PopoverTrigger
          render={<Button size="sm" type="button" variant="ghost" />}
        >
          <BookmarkIcon className="size-4" />
          {t("billing.savedNarratives.title")}
        </PopoverTrigger>
        <PopoverPopup align="end" className="w-72" side="bottom">
          <ScrollArea className="max-h-72">
            {savedQuery.isPending && (
              <div className="flex h-11 items-center px-2">
                <Loader label={t("common.loading")} size="sm" />
              </div>
            )}
            {savedQuery.isError && (
              <Button
                onClick={() =>
                  detached(
                    savedQuery.refetch(),
                    "saved-time-narratives.refetch",
                  )
                }
                size="row"
                variant="ghost"
              >
                {t("common.retry")}
              </Button>
            )}
            {savedQuery.isSuccess && items.length === 0 && (
              <p className="text-muted-foreground px-3 py-2 text-sm">
                {t("billing.savedNarratives.empty")}
              </p>
            )}
            {items.map((item) => (
              <div className="flex min-w-0 items-center" key={item.id}>
                <Button
                  className="min-w-0 flex-1 justify-start"
                  onClick={() => {
                    onSelect(item.narrative, item.narrativeLanguage);
                    setIsOpen(false);
                  }}
                  size="row"
                  type="button"
                  variant="ghost"
                >
                  <TruncatedText render={<bdi />}>{item.name}</TruncatedText>
                </Button>
                <Button
                  aria-label={t("common.deleteConfirmDescription", {
                    name: isolatedText(item.name),
                  })}
                  className="size-11 shrink-0"
                  disabled={remove.isPending}
                  disabledReason={t("common.removing")}
                  onClick={() => {
                    setIsOpen(false);
                    setDeleting(item);
                  }}
                  size="icon"
                  title={t("common.delete")}
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon className="size-4" />
                </Button>
              </div>
            ))}
            {savedQuery.hasNextPage && (
              <Button
                className="w-full"
                disabled={savedQuery.isFetchingNextPage}
                disabledReason={t("caseLaw.loadingMore")}
                onClick={() =>
                  detached(
                    savedQuery.fetchNextPage(),
                    "saved-time-narratives.next-page",
                  )
                }
                type="button"
                variant="ghost"
              >
                {savedQuery.isFetchingNextPage ? (
                  <Loader label={t("common.loading")} size="sm" />
                ) : (
                  t("common.loadMore")
                )}
              </Button>
            )}
          </ScrollArea>
        </PopoverPopup>
      </Popover>
      <SaveNarrativePopover
        narrative={narrative}
        narrativeLanguage={narrativeLanguage}
        onError={reportError}
      />

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !remove.isPending) {
            setDeleting(null);
          }
        }}
        open={deleting !== null}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("common.delete")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("common.deleteConfirmDescription", {
                name: isolatedText(deleting?.name ?? ""),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  disabled={!deleting || remove.isPending}
                  disabledReason={
                    remove.isPending
                      ? t("common.removing")
                      : t("billing.chooseNarrativeToRemove")
                  }
                  onClick={() => {
                    if (deleting) {
                      remove.mutate(deleting.id);
                    }
                  }}
                  variant="destructive"
                >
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

type SavedNarrativeInput = {
  name: string;
  narrative: string;
  narrativeLanguage: string | null;
};

type SaveNarrativePopoverProps = {
  narrative: string;
  narrativeLanguage: string | null;
  onError: (error: Error) => void;
};

/** Keeps the current narrative for reuse under a name, from a popover on the
 *  save button rather than a dialog stacked on the time entry's. */
const SaveNarrativePopover = ({
  narrative,
  narrativeLanguage,
  onError,
}: SaveNarrativePopoverProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [isSaveOpen, setIsSaveOpen] = useState(false);
  const [name, setName] = useState("");
  const nameInputId = useId();
  const previewId = useId();
  const create = useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createSavedTimeNarrative",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (
        saved: SavedNarrativeInput,
        replay: IdempotentRequest,
      ) =>
        await invokeCapability(
          "saved-time-narratives.create",
          async (request) =>
            unwrapApiResponse(
              await api["saved-time-narratives"].post(saved, {
                ...request,
                headers: {
                  "Idempotency-Key": replay.headers["Idempotency-Key"],
                  ...request.headers,
                },
              }),
            ),
        ),
    }),
    onSuccess: () => setIsSaveOpen(false),
    onError,
  });
  const narrativeText = narrativeOneLine(narrative);
  const suggestedName = suggestNarrativeName(narrative);

  return (
    <Popover
      onOpenChange={(open) => {
        if (open) {
          setName(suggestedName);
          setIsSaveOpen(true);
          return;
        }
        if (!create.isPending) {
          setIsSaveOpen(false);
        }
      }}
      open={isSaveOpen}
    >
      <PopoverTrigger
        render={
          <Button
            aria-label={t("billing.savedNarratives.save")}
            disabled={narrativeText.length === 0 || create.isPending}
            disabledReason={
              create.isPending
                ? t("common.saving")
                : t("billing.enterNarrative")
            }
            size="icon-sm"
            title={t("billing.savedNarratives.save")}
            type="button"
            variant="ghost"
          />
        }
      >
        <BookmarkPlusIcon className="size-4" />
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        aria-label={t("billing.savedNarratives.save")}
        className="w-80"
        side="bottom"
      >
        {/* No `dirty`: a name is cheap to retype, and a dirty source here
            would register with the time entry dialog's unsaved-changes
            guard. */}
        <Form
          density="snug"
          dirty={name.trim() !== "" && name !== suggestedName}
          onDiscard={() => {
            setIsSaveOpen(false);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            // The popup is portalled, but React still bubbles the submit to
            // the time entry form this field sits in.
            event.stopPropagation();
            const trimmedName = name.trim();
            if (trimmedName !== "" && !create.isPending) {
              create.mutate({
                name: trimmedName,
                narrative,
                narrativeLanguage,
              });
            }
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={nameInputId}>{t("common.name")}</Label>
            <Input
              aria-describedby={previewId}
              autoComplete="off"
              autoFocus
              id={nameInputId}
              maxLength={SAVED_NARRATIVE_NAME_MAX_LENGTH}
              onChange={(event) => setName(event.currentTarget.value)}
              ref={selectSuggestedName}
              required
              size="sm"
              value={name}
            />
            {/* What gets saved, so the name is not chosen blind. */}
            <TruncatedText
              className="text-muted-foreground text-xs"
              id={previewId}
              render={<bdi />}
            >
              {narrativeText}
            </TruncatedText>
          </div>
          <DecisionBar
            cancel={
              <Button
                disabled={create.isPending}
                disabledReason={t("common.saving")}
                onClick={() => setIsSaveOpen(false)}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t("common.cancel")}
              </Button>
            }
            main={
              <Button
                disabled={name.trim() === "" || create.isPending}
                disabledReason={
                  create.isPending
                    ? t("common.saving")
                    : t("billing.enterNarrativeName")
                }
                size="sm"
                type="submit"
              >
                {t("common.save")}
              </Button>
            }
          />
        </Form>
      </PopoverPopup>
    </Popover>
  );
};
