import { useRef, useState } from "react";
import type { ReactNode } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { InferDataFromTag } from "@tanstack/react-query";
import { getRouteApi, useRouter } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { AUDIT_CHANGES_STATUS } from "@stll/api-contract/audit-log";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import type { ListPurpose } from "@stll/api-contract/list-purposes";
import { rejectionCause } from "@stll/errors/rejection-cause";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import {
  ChevronDownIcon,
  EllipsisIcon,
  FileSearchIcon,
  PlusIcon,
  XIcon,
} from "@stll/ui/icons";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { Input } from "@stll/ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Skeleton } from "@stll/ui/skeleton";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BlockingForm } from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { GenerationCandidatesReview } from "@/components/workspaces/generation-candidates-review";
import { ListItemSources } from "@/components/workspaces/list-item-sources";
import { ItemTypeSelect } from "@/components/workspaces/tasks/item-type-select";
import type { ListItemType } from "@/components/workspaces/tasks/task-detail-constants";
import {
  ExtractFactsDialog,
  ProposedFacts,
  useFactExtractionPhase,
  useNothingFound,
} from "@/features/avt/fact-extraction";
import { isExtractionBusy } from "@/features/avt/fact-extraction.logic";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";
import {
  legalListActivityOptions,
  legalListCandidatesOptions,
  legalListGenerationsOptions,
  legalListItemsOptions,
  legalListKeys,
  legalListOptions,
  legalListsOptions,
  legalListSourcesOptions,
} from "@/lib/workspaces/queries/legal-lists";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { ListSourceAction } from "@/routes/_protected.workspaces/$workspaceId/-components/list-source-action";
import { useDefaultWorkspaceViewRedirect } from "@/routes/_protected.workspaces/$workspaceId/-default-view-redirect";
import {
  listItemHappens,
  PURPOSE_ITEM_TYPE,
  purposeOfEntries,
} from "@/routes/_protected.workspaces/$workspaceId/-list-purposes.logic";

import { ListEntries } from "./-list-entries";
import { ListStart } from "./-list-start";
import {
  FirstListShell,
  ListDetailPending,
  ListDetailShell,
  ListEntriesPending,
  ListsLabel,
  ListsPending,
  ListsShell,
} from "./-lists.pending";

const routeApi = getRouteApi("/_protected/workspaces/$workspaceId/lists");

/** The name a new list starts with, by what it is for. */
const NEW_LIST_NAME = {
  timeline: "workspaces.lists.start.timeline.name",
  facts: "workspaces.lists.start.facts.name",
  questions: "workspaces.lists.start.questions.title",
  requirements: "workspaces.lists.start.requirements.name",
  open: "workspaces.lists.newList",
} as const satisfies Record<ListPurpose, string>;

const NO_SECTION_VALUE = "__none";
const NO_COLUMN_VALUE = "__none";

export function ListsRoutePage() {
  const enabled = useCallerFeatureEnabled(CALLER_FEATURE.legalLists);
  return enabled ? <LegalListsPage /> : <DisabledListsRedirect />;
}

function DisabledListsRedirect() {
  const queryClient = routeApi.useRouteContext({
    select: (context) => context.queryClient,
  });
  const workspaceId = routeApi.useParams({
    select: (params) => params.workspaceId,
  });
  useDefaultWorkspaceViewRedirect({ queryClient, workspaceId });

  return <ListsPending />;
}

function LegalListsPage() {
  const submit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const navigate = routeApi.useNavigate();
  const router = useRouter();
  const workspaceId = routeApi.useParams({
    select: (params) => params.workspaceId,
  });
  const requestedListId = routeApi.useSearch({
    select: (search) => search.list,
  });
  const { data } = useSuspenseQuery(legalListsOptions(workspaceId));
  const selectedListId = requestedListId ?? data.items.at(0)?.id ?? "";
  const [creating, setCreating] = useState<ListPurpose | null>(null);
  const [startingNew, setStartingNew] = useState(false);

  // Counts the reader's own moves between lists. A write that finishes after
  // one of them, or after the page was left, does not move the reader again.
  const moves = useRef(0);
  const followUp = () => {
    const startedAt = moves.current;
    const { href } = router.state.location;
    return () =>
      moves.current === startedAt && router.state.location.href === href;
  };

  const createList = async (purpose: ListPurpose) => {
    const readerStayed = followUp();
    setCreating(purpose);
    const result = await Result.tryPromise(async () => {
      const response = await submit.run({
        operation: `lists.create:${workspaceId}`,
        body: { name: t(NEW_LIST_NAME[purpose]), purpose },
        send: api.lists({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .put,
      });
      return unwrapApiResponse(response);
    });
    setCreating(null);
    if (result.isErr()) {
      getAnalytics().captureError(result.error, {
        fingerprintKey: "LegalListsPage.createList:failure",
        scope: {
          type: "handler",
          handlerId: "LegalListsPage.createList:failure",
        },
      });
      notifyUserError(rejectionCause(result.error), t("errors.actionFailed"));
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: legalListKeys.all(workspaceId),
    });
    if (!readerStayed()) {
      return;
    }
    setStartingNew(false);
    await navigate({
      search: { list: result.value.id },
      replace: true,
    });
  };

  const start = (
    <ListStart
      creating={creating}
      onChoose={(purpose) => detached(createList(purpose), "lists.create")}
    />
  );

  if (data.items.length === 0 && requestedListId === undefined) {
    return <FirstListShell>{start}</FirstListShell>;
  }

  const saveList = resourceMutation({
    mutation: "updateList",
    queryClient,
    mutationFn: async ({
      workspaceId: matterId,
      id,
      ...changes
    }: ListChange & { workspaceId: string }) =>
      await invokeCapability("lists.update", async (request) =>
        unwrapApiResponse(
          await api
            .lists({ workspaceId: toSafeId<"workspace">(matterId) })
            .patch({ id: toSafeId<"legalList">(id), ...changes }, request),
        ),
      ),
  });

  const updateList = async (
    change: ListChange,
  ): Promise<"saved" | "refused"> => {
    const saved = await Result.tryPromise(
      async () => await saveList({ workspaceId, ...change }),
    );
    if (saved.isErr()) {
      notifyUserError(
        rejectionCause(saved.error),
        t("workspaces.lists.changeFailed"),
      );
      return "refused";
    }
    return "saved";
  };

  const renameList = async (name: string) =>
    await updateList({ id: selectedListId, name });

  const restoreList = async (id: string) => {
    if ((await updateList({ id, status: "active" })) === "refused") {
      return;
    }
    moves.current += 1;
    setStartingNew(false);
    // The notice outlives the page, so Undo names where the list is.
    await navigate({
      to: "/workspaces/$workspaceId/lists",
      params: { workspaceId },
      search: { list: id },
    });
  };

  const archiveList = async (id: string) => {
    const readerStayed = followUp();
    if ((await updateList({ id, status: "archived" })) === "refused") {
      return;
    }
    if (readerStayed()) {
      await navigate({ search: {}, replace: true });
    }
    stellaToast.add({
      title: t("workspaces.lists.archived"),
      type: "success",
      action: {
        label: t("common.undo"),
        onClick: () => detached(restoreList(id), "lists.restore"),
      },
    });
  };

  const startNew = () => {
    moves.current += 1;
    setStartingNew(true);
  };

  const openList = (listId: string) => {
    moves.current += 1;
    setStartingNew(false);
    detached(navigate({ search: { list: listId } }), "lists.navigate");
  };

  return (
    <ListsShell
      switcher={
        <Menu>
          <MenuTrigger render={<Button variant="ghost" />}>
            <ListsLabel />
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup
              onValueChange={openList}
              value={startingNew ? "" : selectedListId}
            >
              {data.items.map((list) => (
                <MenuRadioItem closeOnClick key={list.id} value={list.id}>
                  {list.name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            <MenuSeparator />
            <MenuItem onClick={startNew}>
              <PlusIcon />
              {t("workspaces.lists.newList")}
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
      lists={data.items.map((list) => {
        const current = !startingNew && list.id === selectedListId;
        return (
          <Button
            aria-current={current ? "page" : undefined}
            className="w-full justify-start"
            key={list.id}
            onClick={() => openList(list.id)}
            variant={current ? "secondary" : "ghost"}
          >
            <TruncatedText>{list.name}</TruncatedText>
          </Button>
        );
      })}
      createList={
        <Button
          aria-current={startingNew ? "page" : undefined}
          className="w-full justify-start"
          onClick={startNew}
          variant={startingNew ? "secondary" : "ghost"}
        >
          <PlusIcon />
          {t("workspaces.lists.newList")}
        </Button>
      }
    >
      {startingNew ? (
        <ScrollArea axis="vertical" className="h-full">
          {start}
        </ScrollArea>
      ) : (
        <LegalListDetail
          key={selectedListId}
          listId={selectedListId}
          onArchive={() =>
            detached(archiveList(selectedListId), "lists.archive")
          }
          onRename={renameList}
          onRestore={() =>
            detached(restoreList(selectedListId), "lists.restore")
          }
          storedPurpose={
            data.items.find((list) => list.id === selectedListId)?.purpose ??
            null
          }
          workspaceId={workspaceId}
        />
      )}
    </ListsShell>
  );
}

type ListChange = { id: string } & (
  { name: string } | { status: "active" | "archived" }
);

const listQueryFailure = <TData, TError>(view: QueryView<TData, TError>) =>
  queryViewError(view) === undefined ? null : <QueryViewFeedback view={view} />;

type CheckablePage = {
  items: readonly { verified: object | null }[];
  nextCursor: string | null;
};

/** How many entries are checked, or null while more can be loaded. */
const countChecked = (pages: readonly CheckablePage[]): number | null =>
  pages.at(-1)?.nextCursor
    ? null
    : pages
        .flatMap((page) => page.items)
        .filter((item) => item.verified !== null).length;

type ListReadsArgs = {
  workspaceId: string;
  listId: string;
  storedPurpose: ListPurpose | null;
};

/** Everything one list shows, and the first read of it that failed. */
const useListReads = ({
  workspaceId,
  listId,
  storedPurpose,
}: ListReadsArgs) => {
  const user = useAuthenticatedUser();
  const list = useQuery(legalListOptions(workspaceId, listId));
  const listView = queryView(list);
  const listData = listView.type === "items" ? listView.items : undefined;
  const itemsQuery = {
    workspaceId,
    listId,
    viewer: { userId: user.id, organizationId: user.activeOrganizationId },
  };
  // A list without a recorded purpose is read in its own order first; what it
  // holds then decides how it is shown and ordered.
  const unordered = queryView(
    useInfiniteQuery({
      ...legalListItemsOptions(itemsQuery),
      enabled: storedPurpose === null,
    }),
  );
  const purpose =
    storedPurpose ??
    (unordered.type === "items"
      ? purposeOfEntries(unordered.items.pages.flatMap((page) => page.items))
      : "open");
  const items = useInfiniteQuery(
    legalListItemsOptions({
      ...itemsQuery,
      order: purpose === "timeline" ? "date" : "position",
    }),
  );
  const itemsView = queryView(items);
  const itemsData = itemsView.type === "items" ? itemsView.items : undefined;
  const properties = useQuery(propertiesOptions(workspaceId));
  const propertiesView = queryView(properties, { isEmpty: () => false });
  const propertiesData =
    propertiesView.type === "items" ? propertiesView.items : undefined;
  const generations = useQuery(
    legalListGenerationsOptions(workspaceId, listId),
  );
  const generationsView = queryView(generations);
  const generationsData =
    generationsView.type === "items" ? generationsView.items : undefined;
  // stella's own runs show where they stand in `ProposedFacts`.
  const reviewRun = generationsData?.items.find(
    (run) =>
      run.producer === "external" &&
      (run.status === "review" || run.status === "running"),
  );
  const candidates = useQuery(
    legalListCandidatesOptions(workspaceId, listId, reviewRun?.id ?? ""),
  );
  const candidatesView = queryView(candidates);
  const candidatesData =
    candidatesView.type === "items" ? candidatesView.items : undefined;
  const feedback =
    listQueryFailure(itemsView) ??
    listQueryFailure(unordered) ??
    listQueryFailure(listView) ??
    listQueryFailure(propertiesView) ??
    listQueryFailure(generationsView) ??
    (reviewRun && listQueryFailure(candidatesView));

  return {
    candidatesData,
    feedback,
    items,
    itemsData,
    itemsView,
    listData,
    listView,
    propertiesData,
    purpose,
    reviewRun,
  };
};

type LegalListDetailProps = {
  workspaceId: string;
  listId: string;
  onArchive: () => void;
  onRename: (name: string) => Promise<"saved" | "refused">;
  onRestore: () => void;
  /** What the list was made for, or null where nobody recorded it. */
  storedPurpose: ListPurpose | null;
};

type EntryDay = {
  workspaceId: string;
  itemEntityId: string;
  day: string | null;
};

/** The one form open above the entries. */
type OpenForm = "none" | "entry" | "section" | "column";

const LegalListDetail = ({
  workspaceId,
  listId,
  onArchive,
  onRename,
  onRestore,
  storedPurpose,
}: LegalListDetailProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const {
    candidatesData,
    feedback,
    items,
    itemsData,
    itemsView,
    listData,
    listView,
    propertiesData,
    purpose,
    reviewRun,
  } = useListReads({ listId, storedPurpose, workspaceId });
  const rename = useInlineRename({
    initial: listData?.name ?? "",
    onCommit: async (name, { setError }) => {
      if ((await onRename(name)) === "refused") {
        setError(t("workspaces.lists.changeFailed"));
      }
    },
  });
  const [sourceItemId, setSourceItemId] = useState("");
  const [openForm, setOpenForm] = useState<OpenForm>("none");
  const [fillingIn, setFillingIn] = useState(false);
  const [startedRunId, setStartedRunId] = useState<string | null>(null);
  const canFillIn = useCallerFeatureEnabled(CALLER_FEATURE.verification);
  const extraction = useFactExtractionPhase(workspaceId, listId);
  const readingDocuments = isExtractionBusy(extraction);
  const nothingFound = useNothingFound({
    listId,
    phase: extraction,
    startedRunId,
    workspaceId,
  });

  const verifyItem = async (itemEntityId: string) => {
    const listsApi = api.lists({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });

    const response = await invokeCapability(
      "lists.items.reviews.update",
      async (request) =>
        listsApi["item-reviews"].post(
          {
            listId: toSafeId<"legalList">(listId),
            itemEntityId: toSafeId<"entity">(itemEntityId),
            decision: "verified",
          },
          request,
        ),
    );
    if (response.error) {
      notifyUserError(toAPIError(response.error), t("errors.actionFailed"));
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: legalListKeys.items(workspaceId, listId),
    });
  };

  // One scope per list, so the day picked last is the day that is stored.
  const { mutateAsync: writeDate } = useResourceMutation({
    resource: { mutation: "updateListItem" },
    scope: { id: `lists.item-date:${listId}` },
    mutationFn: async ({
      workspaceId: matterId,
      itemEntityId,
      day,
    }: EntryDay) =>
      await invokeCapability("lists.items.update", async (request) =>
        unwrapApiResponse(
          await api
            .lists({ workspaceId: toSafeId<"workspace">(matterId) })
            .items.patch(
              {
                listId: toSafeId<"legalList">(listId),
                itemEntityId: toSafeId<"entity">(itemEntityId),
                occurredOn:
                  day === null ? null : { date: day, precision: "day" },
              },
              request,
            ),
        ),
      ),
  });

  const saveDate = async (itemEntityId: string, day: string | null) => {
    const saved = await Result.tryPromise(
      async () => await writeDate({ workspaceId, itemEntityId, day }),
    );
    if (saved.isErr()) {
      notifyUserError(
        rejectionCause(saved.error),
        t("workspaces.lists.dates.saveFailed"),
      );
    }
  };

  if (!listData) {
    return listQueryFailure(listView) ?? <ListDetailPending />;
  }
  if (listData.status === "archived") {
    return (
      <ListDetailShell
        heading={
          <ListDetailHeading
            checked={null}
            description={t("workspaces.lists.archived")}
            entries={listData.itemCount}
            name={<TruncatedText>{listData.name}</TruncatedText>}
          />
        }
        tools={
          <Button onClick={onRestore} variant="outline">
            {t("common.restore")}
          </Button>
        }
      >
        {feedback}
      </ListDetailShell>
    );
  }
  const listItems = itemsData?.pages.flatMap((page) => page.items);
  const checked = itemsData ? countChecked(itemsData.pages) : null;
  const readsDocuments = purpose === "facts" && canFillIn;
  const form =
    listItems?.length === 0 && openForm === "none" && !readingDocuments
      ? "entry"
      : openForm;
  const closeForm = () => setOpenForm("none");

  return (
    <ListDetailShell
      heading={
        <ListDetailHeading
          checked={checked}
          description={listData.description}
          entries={
            checked === null || !listItems
              ? listData.itemCount
              : listItems.length
          }
          name={
            rename.state.mode === "edit" ? (
              <InlineRenameInput
                aria-label={t("common.name")}
                maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                onCancel={rename.cancel}
                onCommit={() => detached(rename.commit(), "lists.rename")}
                onValueChange={rename.setDraft}
                value={rename.state.draft}
              />
            ) : (
              <TruncatedText>{listData.name}</TruncatedText>
            )
          }
        />
      }
      tools={
        <ListTools
          fillIn={
            readsDocuments ? (
              <Button
                className="w-full @lg/list:w-auto"
                disabled={readingDocuments}
                disabledReason={t("avt.extraction.busy")}
                onClick={() => setFillingIn(true)}
              >
                <FileSearchIcon />
                {t("workspaces.lists.fillIn")}
              </Button>
            ) : null
          }
          addingEntry={form === "entry"}
          onArchive={onArchive}
          onOpenForm={setOpenForm}
          onRename={() => rename.startEditing()}
        />
      }
      panel={
        sourceItemId === "" ? null : (
          <ItemSourcesPanel
            itemEntityId={sourceItemId}
            listId={listId}
            onClose={() => setSourceItemId("")}
            workspaceId={workspaceId}
          />
        )
      }
    >
      {feedback}
      <ProposedFacts
        canDecide
        canExtract={readsDocuments}
        listId={listId}
        onExtract={() => setFillingIn(true)}
        phase={extraction}
        workspaceId={workspaceId}
      />
      {nothingFound && (
        <p className="text-muted-foreground text-sm" role="status">
          {t("avt.extraction.nothingFound")}
        </p>
      )}
      {form === "entry" && (
        <ListCreateItemForm
          initialType={PURPOSE_ITEM_TYPE[purpose]}
          listId={listId}
          onClose={openForm === "entry" ? closeForm : undefined}
          onCreated={() => setOpenForm("entry")}
          sections={listData.sections}
          workspaceId={workspaceId}
        />
      )}
      {form === "section" && (
        <AddSectionForm
          listId={listId}
          onClose={closeForm}
          workspaceId={workspaceId}
        />
      )}
      {form === "column" && propertiesData && (
        <AddColumnForm
          columns={listData.columns}
          listId={listId}
          onClose={closeForm}
          properties={propertiesData}
          workspaceId={workspaceId}
        />
      )}
      {reviewRun && candidatesData && (
        <GenerationCandidatesReview
          canDecide
          candidates={candidatesData.items}
          layout="strip"
          listId={listId}
          runId={reviewRun.id}
          title={reviewRun.instruction}
          workspaceId={workspaceId}
        />
      )}
      {itemsView.type === "pending" && <ListEntriesPending />}
      {listItems && (
        <ListEntries
          complete={!items.hasNextPage}
          entries={listItems}
          listData={listData}
          openProof={(itemId) =>
            setSourceItemId((current) => (current === itemId ? "" : itemId))
          }
          propertiesData={propertiesData}
          purpose={purpose}
          saveDate={saveDate}
          verifyItem={verifyItem}
          workspaceId={workspaceId}
        />
      )}
      {items.hasNextPage && (
        <Button
          className="self-center"
          disabled={items.isFetchingNextPage}
          disabledReason={t("common.loading")}
          onClick={() =>
            detached(items.fetchNextPage(), "lists.fetch-next-page")
          }
          variant="outline"
        >
          {t("common.loadMore")}
        </Button>
      )}
      {readsDocuments && (
        <ExtractFactsDialog
          listId={listId}
          onOpenChange={setFillingIn}
          onStarted={setStartedRunId}
          open={fillingIn}
          workspaceId={workspaceId}
        />
      )}
    </ListDetailShell>
  );
};

type ListToolsProps = {
  /** The entry form is open, so its button would only repeat it. */
  addingEntry: boolean;
  /** Leads the tools where the list can be filled in from documents. */
  fillIn: ReactNode;
  onArchive: () => void;
  onOpenForm: (form: OpenForm) => void;
  onRename: () => void;
};

const ListTools = ({
  addingEntry,
  fillIn,
  onArchive,
  onOpenForm,
  onRename,
}: ListToolsProps) => {
  const t = useTranslations();
  return (
    <>
      {fillIn}
      {!addingEntry && (
        <Button
          onClick={() => onOpenForm("entry")}
          variant={fillIn === null ? "default" : "outline"}
        >
          <PlusIcon />
          {t("workspaces.lists.addEntry")}
        </Button>
      )}
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-label={t("common.actions")}
              size="icon"
              variant="ghost"
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={onRename}>{t("common.rename")}</MenuItem>
          <MenuItem onClick={() => onOpenForm("section")}>
            {t("workspaces.lists.addSection")}
          </MenuItem>
          <MenuItem onClick={() => onOpenForm("column")}>
            {t("workspaces.lists.addColumn")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onArchive}>{t("common.archive")}</MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
};

type ListDetailData = InferDataFromTag<
  unknown,
  ReturnType<typeof legalListOptions>["queryKey"]
>;

type ListProperties = InferDataFromTag<
  unknown,
  ReturnType<typeof propertiesOptions>["queryKey"]
>;

type ListDetailHeadingProps = {
  name: ReactNode;
  description: string | null;
  entries: number;
  /** How many entries are checked, or null while more can be loaded. */
  checked: number | null;
};

const ListDetailHeading = ({
  name,
  description,
  entries,
  checked,
}: ListDetailHeadingProps) => {
  const t = useTranslations();
  return (
    <>
      <Heading className="min-w-0" level={2} variant="title">
        {name}
      </Heading>
      <p className="text-muted-foreground text-sm">
        {description ??
          (checked === null || checked === 0
            ? t("workspaces.lists.entries", { count: entries })
            : t("workspaces.lists.entriesChecked", {
                checked,
                count: entries,
              }))}
      </p>
    </>
  );
};

type AddSectionFormProps = {
  workspaceId: string;
  listId: string;
  onClose: () => void;
};

const AddSectionForm = ({
  workspaceId,
  listId,
  onClose,
}: AddSectionFormProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit();
  const [sectionName, setSectionName] = useState("");

  const createSection = async () => {
    const nextSectionName = sectionName.trim();
    if (nextSectionName.length === 0) {
      return;
    }
    const result = await Result.tryPromise(async () => {
      const response = await submit.run({
        operation: `lists.sections.create:${workspaceId}`,
        body: {
          listId: toSafeId<"legalList">(listId),
          name: nextSectionName,
        },
        send: api.lists({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .sections.post,
      });
      unwrapApiResponse(response);
    });
    if (result.isErr()) {
      notifyUserError(rejectionCause(result.error), t("errors.actionFailed"));
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: legalListKeys.detail(workspaceId, listId),
    });
    onClose();
  };

  return (
    <BlockingForm density="compact" layout="inline" onSubmit={createSection}>
      <Input
        aria-label={t("workspaces.lists.addSection")}
        autoFocus
        maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
        onChange={(event) => setSectionName(event.target.value)}
        placeholder={t("common.name")}
        value={sectionName}
      />
      <Button
        disabled={sectionName.trim().length === 0}
        disabledReason={t("common.enterName")}
        type="submit"
      >
        {t("workspaces.lists.addSection")}
      </Button>
      <Button onClick={onClose} type="button" variant="ghost">
        {t("common.cancel")}
      </Button>
    </BlockingForm>
  );
};

type AddColumnFormProps = {
  workspaceId: string;
  listId: string;
  columns: ListDetailData["columns"];
  onClose: () => void;
  properties: ListProperties;
};

const AddColumnForm = ({
  workspaceId,
  listId,
  columns,
  onClose,
  properties,
}: AddColumnFormProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit();
  const propertyName = usePropertyDisplayName();
  const [selectedPropertyId, setSelectedPropertyId] = useState(NO_COLUMN_VALUE);

  const addColumn = async () => {
    if (selectedPropertyId === NO_COLUMN_VALUE) {
      return;
    }
    const result = await Result.tryPromise(async () => {
      const response = await submit.run({
        operation: `lists.columns.create:${workspaceId}`,
        body: {
          listId: toSafeId<"legalList">(listId),
          propertyId: toSafeId<"property">(selectedPropertyId),
        },
        send: api.lists({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .columns.post,
      });
      unwrapApiResponse(response);
    });
    if (result.isErr()) {
      notifyUserError(rejectionCause(result.error), t("errors.actionFailed"));
      return;
    }
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: legalListKeys.detail(workspaceId, listId),
      }),
      queryClient.invalidateQueries({
        queryKey: legalListKeys.items(workspaceId, listId),
      }),
    ]);
    onClose();
  };

  return (
    <BlockingForm density="compact" layout="inline" onSubmit={addColumn}>
      <Select
        onValueChange={(value) =>
          setSelectedPropertyId(value ?? NO_COLUMN_VALUE)
        }
        value={selectedPropertyId}
      >
        <SelectTrigger aria-label={t("common.columns")} className="w-64">
          <SelectValue>
            {(value) =>
              properties.find((property) => property.id === value)?.name ??
              t("workspaces.lists.selectColumnToAdd")
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {properties
            .filter(
              (property) =>
                !columns.some((column) => column.propertyId === property.id),
            )
            .map((property) => (
              <SelectItem key={property.id} value={property.id}>
                {propertyName(property)}
              </SelectItem>
            ))}
        </SelectPopup>
      </Select>
      <Button
        disabled={selectedPropertyId === NO_COLUMN_VALUE}
        disabledReason={t("workspaces.lists.selectColumnToAdd")}
        type="submit"
      >
        {t("workspaces.lists.addColumn")}
      </Button>
      <Button onClick={onClose} type="button" variant="ghost">
        {t("common.cancel")}
      </Button>
    </BlockingForm>
  );
};

const TASK_NAME_MAX_LENGTH = 255;

type ListCreateItemFormProps = {
  initialType: ListItemType;
  listId: string;
  /** Absent while the form stands in for an empty list's entries. */
  onClose: (() => void) | undefined;
  onCreated: () => void;
  sections: ListDetailData["sections"];
  workspaceId: string;
};

const ListCreateItemForm = ({
  initialType,
  listId,
  onClose,
  onCreated,
  sections,
  workspaceId,
}: ListCreateItemFormProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit();
  const [name, setName] = useState("");
  const [chosenType, setChosenType] = useState<ListItemType | null>(null);
  const itemType = chosenType ?? initialType;
  const [selectedSectionId, setSelectedSectionId] = useState(NO_SECTION_VALUE);
  const [creating, setCreating] = useState(false);
  const [day, setDay] = useState<string | null>(null);
  const happens = listItemHappens(itemType);
  const nameRef = useRef<HTMLInputElement>(null);

  const createItem = async () => {
    const itemName = name.trim();
    if (itemName.length === 0) {
      return;
    }
    setCreating(true);
    const result = await Result.tryPromise(async () => {
      const response = await submit.run({
        operation: `tasks.create:${workspaceId}`,
        body: {
          name: itemName,
          listId: toSafeId<"legalList">(listId),
          listItemType: itemType,
          ...(happens &&
            day !== null && {
              occurredOn: { date: day, precision: "day" as const },
            }),
          ...(selectedSectionId !== NO_SECTION_VALUE && {
            listSectionId: toSafeId<"legalListSection">(selectedSectionId),
          }),
        },
        send: async (body, replayRequest) =>
          invokeCapability("tasks.create", async (request) =>
            api
              .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
              .put(body, {
                ...request,
                headers: {
                  "Idempotency-Key": replayRequest.headers["Idempotency-Key"],
                  ...request.headers,
                },
              }),
          ),
      });
      unwrapApiResponse(response);
    });
    setCreating(false);
    if (result.isErr()) {
      getAnalytics().captureError(result.error, {
        fingerprintKey: "LegalListDetail.createItem:failure",
        scope: {
          type: "handler",
          handlerId: "LegalListDetail.createItem:failure",
        },
      });
      notifyUserError(rejectionCause(result.error), t("errors.actionFailed"));
      return;
    }
    setName("");
    setDay(null);
    onCreated();
    nameRef.current?.focus();
    await queryClient.invalidateQueries({
      queryKey: legalListKeys.detail(workspaceId, listId),
    });
  };

  return (
    <BlockingForm density="compact" layout="inline" onSubmit={createItem}>
      <Input
        aria-label={t("workspaces.lists.addEntry")}
        autoFocus={onClose !== undefined}
        maxLength={TASK_NAME_MAX_LENGTH}
        onChange={(event) => setName(event.target.value)}
        placeholder={t("workspaces.lists.addEntry")}
        ref={nameRef}
        value={name}
      />
      <ItemTypeSelect
        placement="form"
        ariaLabel={t("common.kind")}
        value={itemType}
        onChange={setChosenType}
      />
      {happens && (
        <DatePickerPopover
          className="w-44"
          day="organization"
          onChange={setDay}
          placeholderLabel={t("workspaces.lists.addDate")}
          value={day}
          variant="field"
        />
      )}
      {sections.length > 0 && (
        <Select
          onValueChange={(value) =>
            setSelectedSectionId(value ?? NO_SECTION_VALUE)
          }
          value={selectedSectionId}
        >
          <SelectTrigger
            aria-label={t("workspaces.lists.section")}
            className="w-48"
          >
            <SelectValue>
              {(value) =>
                sections.find((section) => section.id === value)?.name ??
                t("workspaces.lists.section")
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={NO_SECTION_VALUE}>
              {t("workspaces.lists.otherEntries")}
            </SelectItem>
            {sections.map((section) => (
              <SelectItem key={section.id} value={section.id}>
                {section.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      <Button
        disabled={creating || name.trim().length === 0}
        disabledReason={creating ? t("common.creating") : t("common.enterName")}
        type="submit"
      >
        <PlusIcon />
        {t("common.add")}
      </Button>
      {onClose && (
        <Button onClick={onClose} type="button" variant="ghost">
          {t("common.cancel")}
        </Button>
      )}
    </BlockingForm>
  );
};

type ItemSourcesPanelProps = {
  workspaceId: string;
  listId: string;
  itemEntityId: string;
  onClose: () => void;
};

const ItemSourcesPanel = ({
  workspaceId,
  listId,
  itemEntityId,
  onClose,
}: ItemSourcesPanelProps) => {
  const user = useAuthenticatedUser();
  const t = useTranslations();
  const formatter = useFormatter();
  const dataQuery = useQuery(
    legalListSourcesOptions({
      workspaceId,
      listId,
      itemEntityId,
      viewer: { userId: user.id, organizationId: user.activeOrganizationId },
    }),
  );
  const { isPending } = dataQuery;
  const activity = useQuery(
    legalListActivityOptions({
      workspaceId,
      listId,
      itemEntityId,
      viewer: { userId: user.id, organizationId: user.activeOrganizationId },
    }),
  );
  const activityView = queryView(activity);
  const activityData =
    activityView.type === "items" ? activityView.items : undefined;

  return (
    <aside className="bg-background flex max-h-72 min-h-0 shrink-0 flex-col border-t">
      <ScrollArea axis="vertical">
        <div className="p-4">
          <QueryViewFeedback view={activityView} />
          <div className="mb-3 flex items-center justify-between">
            <Heading level={3} variant="label">
              {t("common.document")}
            </Heading>
            <Button
              aria-label={t("common.close")}
              onClick={onClose}
              size="icon-sm"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </div>
          <ListSourceAction
            workspaceId={workspaceId}
            listId={listId}
            itemEntityId={itemEntityId}
          />
          {isPending ? (
            <Skeleton className="h-16 w-full" />
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="grid content-start gap-2">
                <ListItemSources
                  workspaceId={workspaceId}
                  listId={listId}
                  itemEntityId={itemEntityId}
                />
              </div>
              <section>
                <Heading className="mb-2" level={4} variant="label">
                  {t("common.history")}
                </Heading>
                <ol className="grid gap-2">
                  {activityData?.items.map((event) => (
                    <li
                      className="rounded-lg border p-3 text-xs"
                      key={event.id}
                    >
                      <p>
                        <ActivityLabel
                          action={event.action}
                          operation={event.operation}
                        />
                      </p>
                      <p className="text-muted-foreground mt-1">
                        {event.actorName ??
                          t("workspaces.overview.activity.deletedUser")}
                        {" · "}
                        {formatter.dateTime(new Date(event.createdAt))}
                      </p>
                      {event.changesStatus ===
                        AUDIT_CHANGES_STATUS.featureUnavailable && (
                        <p className="text-muted-foreground mt-1">
                          {t("common.detailsUnavailable")}
                        </p>
                      )}
                    </li>
                  ))}
                  {activityData?.items.length === 0 && (
                    <li className="text-muted-foreground text-sm">
                      {t("common.empty")}
                    </li>
                  )}
                </ol>
              </section>
            </div>
          )}
        </div>
      </ScrollArea>
    </aside>
  );
};

const ActivityLabel = ({
  operation,
  action,
}: {
  operation: string | null;
  action: string;
}) => {
  const t = useTranslations();
  if (operation === "source_added") {
    return `${t("workspaces.overview.activity.actorActions.added")} · ${t("common.document")}`;
  }
  if (operation === "source_verified") {
    return `${t("workspaces.overview.activity.actorActions.reviewed")} · ${t("common.document")}`;
  }
  if (operation === "review_recorded") {
    return t("workspaces.overview.activity.actorActions.reviewed");
  }
  if (operation === "generation_candidate_accepted") {
    return t("workspaces.overview.activity.actorActions.created");
  }
  switch (action) {
    case "create":
      return t("workspaces.overview.activity.actorActions.created");
    case "update":
      return t("workspaces.overview.activity.actorActions.updated");
    case "delete":
      return t("workspaces.overview.activity.actorActions.deleted");
    case "execute":
      return t("workspaces.overview.activity.actorActions.executed");
    case "review":
      return t("workspaces.overview.activity.actorActions.reviewed");
    case "cancel":
      return t("workspaces.overview.activity.actorActions.cancelled");
    default:
      return t("common.history");
  }
};
