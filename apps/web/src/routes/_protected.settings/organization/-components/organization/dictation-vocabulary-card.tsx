import { useRef, useState } from "react";

import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  dictationTermFileText,
  readDictationTerm,
} from "@stll/api-contract/dictation-vocabulary";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { useDebouncedCallback } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { DownloadIcon, Trash2Icon, UploadIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  List,
  ListGroup,
  ListGroupAction,
  ListGroupCount,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemTitle,
} from "@stll/ui/list";
import { SearchField } from "@stll/ui/search-field";
import { stellaToast } from "@stll/ui/toast";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { downloadFile } from "@/lib/utils";
import { resourceMutation } from "@/lib/workspace-realtime";
import { DictationImportSheet } from "@/routes/_protected.settings/organization/-components/organization/dictation-import-sheet";
import {
  addDictationTerm,
  deleteDictationTerms,
  type DictationBatchFailure,
  dictationVocabularyOptions,
  type DictationVocabularyTerm,
  exportDictationTerms,
} from "@/routes/_protected.settings/organization/-queries/dictation-vocabulary";

const SEARCH_DEBOUNCE_MS = 250;

const VocabularyHeading = ({
  total,
  max,
}: {
  total: number;
  max: number | undefined;
}) => {
  const t = useTranslations();
  const title = t("settings.organization.dictation.wordsTitle");
  const count =
    max === undefined
      ? undefined
      : t("settings.organization.dictation.count", { total, max });

  return (
    <ListGroupHeading>
      <ListGroupTitle id="dictation-vocabulary-title">
        {count !== undefined && total === 0 ? (
          <DottedDetail title={title} detail={count}>
            {title}
          </DottedDetail>
        ) : (
          <>
            {title}
            {count !== undefined && <ListGroupCount count={count} />}
          </>
        )}
      </ListGroupTitle>
    </ListGroupHeading>
  );
};

/**
 * The organization's dictation words: one list every member's dictation
 * uses. It may hold thousands of words, so it is searched and paged on the
 * server and only the loaded pages are drawn.
 */
export const DictationVocabularyCard = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId } = useAuthenticatedUser();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  // The search the list was read with: the typed text once it settles.
  const [serverSearch, setServerSearch] = useState(toSearchQuery(""));
  const settleSearch = useDebouncedCallback((value: string) => {
    setServerSearch(toSearchQuery(value));
  }, SEARCH_DEBOUNCE_MS);
  const changeSearch = (value: string) => {
    setSearch(value);
    settleSearch(value);
  };
  const [selected, setSelected] = useState<
    ReadonlySet<DictationVocabularyTerm["id"]>
  >(new Set());
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [importing, setImporting] = useState(false);
  const list = useInfiniteQuery(
    dictationVocabularyOptions(activeOrganizationId, serverSearch),
  );
  const firstPage = list.data?.pages.at(0);
  const words =
    list.data === undefined
      ? []
      : list.data.pages.flatMap(({ items }) => items);
  // The words' resource contracts refresh the list after every write. A
  // batch that failed leaves the others' words removed; the write still
  // settles, so the list refreshes either way. The type arguments are
  // explicit: useMutation's contextual type would otherwise infer the answer
  // as unknown.
  const remove = useMutation({
    mutationFn: resourceMutation<
      "deleteDictationVocabulary",
      { deleted: number; failure: DictationBatchFailure },
      {
        ids: readonly DictationVocabularyTerm["id"][];
        errorOwner: "toast" | "dialog";
      }
    >({
      mutation: "deleteDictationVocabulary",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async ({ ids }) => await deleteDictationTerms(ids),
    }),
    onSuccess: ({ deleted, failure }) => {
      // Together: the question names how many are selected.
      setConfirmingDelete(false);
      setSelected(new Set());
      if (deleted > 0 || failure === null) {
        stellaToast.add({
          title: t("settings.organization.dictation.deletedToast", {
            count: deleted,
          }),
          type: "success",
        });
      }
      if (failure !== null) {
        notifyUserError(failure.error, t("errors.actionFailed"));
      }
    },
    onError: (error, { errorOwner }) => {
      if (errorOwner === "toast") {
        notifyUserError(error, t("errors.actionFailed"));
      }
    },
  });
  const removeSelected = async (): Promise<DestructiveConfirmOutcome> => {
    await remove.mutateAsync({ ids: [...selected], errorOwner: "dialog" });
    return "done";
  };
  const [exporting, setExporting] = useState(false);
  const download = async () => {
    setExporting(true);
    const exported = await Result.tryPromise(exportDictationTerms);
    setExporting(false);
    if (exported.isErr()) {
      notifyUserError(exported.error, t("errors.actionFailed"));
      return;
    }
    downloadFile(
      new Blob(
        [
          dictationTermFileText(
            // An organization's words have no misheard forms.
            exported.value.map((word) => ({ word, misheard: [] })),
            "text",
          ),
        ],
        { type: "text/plain;charset=utf-8" },
      ),
      t("settings.organization.dictation.exportFileName"),
      "non-word",
    );
  };
  const toggle = (id: DictationVocabularyTerm["id"], checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  };
  const total = firstPage?.total ?? 0;
  const max = firstPage?.max;
  return (
    <ListGroup aria-labelledby="dictation-vocabulary-title">
      <ListGroupHeader>
        <VocabularyHeading total={total} max={max} />
        <ListGroupAction>
          <Button
            disabled={!canEdit}
            disabledReason={t("errors.api.forbidden")}
            onClick={() => {
              setImporting(true);
            }}
            size="sm"
            variant="outline"
          >
            <UploadIcon />
            {t("settings.organization.dictation.addMany")}
          </Button>
          {total > 0 && (
            <Button
              loading={exporting}
              onClick={() => {
                detached(download(), "dictation-vocabulary-card.export");
              }}
              size="sm"
              variant="ghost"
            >
              <DownloadIcon />
              {t("settings.organization.dictation.export")}
            </Button>
          )}
        </ListGroupAction>
      </ListGroupHeader>
      <AddWordForm canEdit={canEdit} full={max !== undefined && total >= max} />
      <div className="flex flex-wrap items-center gap-2">
        {/* Only a list known to hold no word has nothing to search. While a
            read is under way the field stays, and keeps the keyboard. */}
        {(firstPage === undefined ||
          total > 0 ||
          search !== "" ||
          serverSearch.length > 0) && (
          <SearchField
            ref={searchFieldRef}
            aria-label={t("settings.organization.dictation.searchPlaceholder")}
            clearLabel={t("common.clearSearch")}
            groupClassName="min-w-0 flex-1"
            onValueChange={changeSearch}
            placeholder={t("settings.organization.dictation.searchPlaceholder")}
            value={search}
          />
        )}
        {selected.size > 0 && (
          <Button
            disabled={!canEdit}
            disabledReason={t("errors.api.forbidden")}
            onClick={() => {
              setConfirmingDelete(true);
            }}
            size="sm"
            variant="destructive-outline"
          >
            <Trash2Icon />
            {t("settings.organization.dictation.deleteSelected", {
              count: selected.size,
            })}
          </Button>
        )}
      </div>
      {serverSearch.length > 0 && firstPage !== undefined && (
        <p
          aria-live="polite"
          className="text-muted-foreground text-xs tabular-nums"
        >
          {t("settings.organization.dictation.matchingCount", {
            count: firstPage.matching,
          })}
        </p>
      )}
      <List
        aria-busy={list.isFetching}
        hidden={
          list.isSuccess &&
          !list.isFetching &&
          words.length === 0 &&
          serverSearch.length === 0
        }
      >
        {(() => {
          const removingIds = remove.isPending
            ? new Set(remove.variables.ids)
            : null;
          return words.map((word) => (
            <ListItem key={word.id}>
              <Checkbox
                aria-label={t("settings.organization.dictation.selectWord", {
                  word: word.term,
                })}
                checked={selected.has(word.id)}
                disabled={!canEdit}
                onCheckedChange={(checked) => {
                  toggle(word.id, checked);
                }}
              />
              <ListItemContent>
                <ListItemTitle>
                  <BidiText>{word.term}</BidiText>
                </ListItemTitle>
              </ListItemContent>
              <ListItemActions>
                <Button
                  aria-label={t("settings.organization.dictation.deleteWord", {
                    word: word.term,
                  })}
                  disabled={!canEdit}
                  disabledReason={t("errors.api.forbidden")}
                  loading={removingIds !== null && removingIds.has(word.id)}
                  onClick={() => {
                    remove.mutate({ ids: [word.id], errorOwner: "toast" });
                  }}
                  size="icon-sm"
                  tooltip={t("settings.organization.dictation.deleteWord", {
                    word: word.term,
                  })}
                  variant="ghost"
                >
                  <Trash2Icon />
                </Button>
              </ListItemActions>
            </ListItem>
          ));
        })()}
        {list.isSuccess && serverSearch.length > 0 && words.length === 0 && (
          <CollectionEmpty
            filters={null}
            layout="list"
            noRecords={t("settings.organization.dictation.empty")}
            search={{
              query: serverSearch,
              onClear: () => {
                setSearch("");
                settleSearch.cancel();
                setServerSearch(toSearchQuery(""));
              },
              field: searchFieldRef,
            }}
          />
        )}
      </List>
      <SettledQueryViewFeedback view={queryView(list)} />
      {list.hasNextPage && (
        <Button
          className="self-center"
          loading={list.isFetchingNextPage}
          onClick={() => {
            detached(
              list.fetchNextPage(),
              "dictation-vocabulary-card.fetch-next-page",
            );
          }}
          size="sm"
          variant="ghost"
        >
          {t("settings.organization.dictation.showMore", {
            shown: words.length,
            matching: firstPage?.matching ?? words.length,
          })}
        </Button>
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        confirmation={String(selected.size)}
        description={t(
          "settings.organization.dictation.deleteSelectedDescription",
        )}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("settings.organization.dictation.deleteSelectedInput", {
          number: String(selected.size),
        })}
        loading={remove.isPending}
        phrase="in-label"
        onConfirm={removeSelected}
        onOpenChange={setConfirmingDelete}
        open={confirmingDelete}
        title={t("settings.organization.dictation.deleteSelectedTitle", {
          count: selected.size,
        })}
      />
      <DictationImportSheet onOpenChange={setImporting} open={importing} />
    </ListGroup>
  );
};

/** One word typed in, checked against the same rules the list keeps. */
const AddWordForm = ({
  canEdit,
  full,
}: {
  canEdit: boolean;
  full: boolean;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const reading = readDictationTerm(draft);
  const add = useMutation({
    mutationFn: resourceMutation<
      "addDictationVocabulary",
      { added: number },
      string
    >({
      mutation: "addDictationVocabulary",
      queryClient,
      scope: { type: "organization" },
      mutationFn: addDictationTerm,
    }),
    onSuccess: ({ added }, term) => {
      setDraft("");
      stellaToast.add({
        title:
          added === 0
            ? t("settings.organization.dictation.alreadyListedToast", {
                word: term,
              })
            : t("settings.organization.dictation.addedToast", { word: term }),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  const problem = wordProblem(reading.type);
  const addDisabled = !canEdit || problem !== null || full;
  const resolveAddDisabledReason = () => {
    if (!canEdit) {
      return t("errors.api.forbidden");
    }
    if (full) {
      return t("settings.organization.dictation.full");
    }
    return problem === null ? undefined : t(problem);
  };

  return (
    <Form
      action={() => {
        // A blank, refused or over-limit word says why next to the field.
        if (canEdit && reading.type === "term" && !full) {
          add.mutate(reading.term);
        }
      }}
      density="compact"
    >
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Input
            aria-describedby={
              problem === null ? undefined : "dictation-word-problem"
            }
            aria-invalid={problem !== null}
            aria-label={t("settings.organization.dictation.addLabel")}
            autoComplete="off"
            disabled={!canEdit || add.isPending || full}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
            placeholder={t("settings.organization.dictation.addLabel")}
            value={draft}
          />
          {problem !== null && (
            <p className="text-destructive text-xs" id="dictation-word-problem">
              {t(problem)}
            </p>
          )}
          {full && (
            <p className="text-muted-foreground text-xs">
              {t("settings.organization.dictation.full")}
            </p>
          )}
        </div>
        {(draft.trim() !== "" || add.isPending) && (
          <Button
            disabled={addDisabled}
            disabledReason={resolveAddDisabledReason()}
            loading={add.isPending}
            type="submit"
          >
            {t("common.add")}
          </Button>
        )}
      </div>
    </Form>
  );
};

const wordProblem = (reading: ReturnType<typeof readDictationTerm>["type"]) => {
  switch (reading) {
    case "term":
    case "blank":
      return null;
    case "too-long":
      return "settings.organization.dictation.tooLong" as const;
    case "invalid":
      return "settings.organization.dictation.invalid" as const;
    default:
      reading satisfies never;
      return panic("Unknown dictation word reading");
  }
};
