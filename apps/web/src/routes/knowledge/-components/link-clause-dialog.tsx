import type { ComponentProps } from "react";
import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { SearchIcon, TextQuoteIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { MenuPreviewLayout, PreviewPane } from "@stll/ui/preview-pane";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  allClausesOptions,
  clauseCategoriesOptions,
  templateClausesOptions,
  templatePreviewOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { ClauseBody } from "@/routes/knowledge/-components/clause-body";
import { filterClauseLinkCandidates } from "@/routes/knowledge/-components/link-clause-dialog.logic";
import {
  type ClauseLink,
  useLinkTemplateClause,
} from "@/routes/knowledge/-components/use-link-template-clause";

// ── Types ────────────────────────────────────────────

type LinkClauseDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templateId: string;
  /** Preselect this slot (e.g. opened from the slot's inspector face). */
  defaultSlotName?: string | undefined;
  /** Slot names already claimed by a not-yet-saved (deferred) link-row rename.
   *  The server still records the old name, so these slots look free in the
   *  links query; treat them as taken so a second link row can't be created
   *  for a name a pending rename is about to occupy. */
  reservedSlotNames: readonly string[];
};

// Select values for the slot picker. Discovered slot names are
// prefixed so the "none"/"custom" sentinels can never collide with
// a real slot that happens to carry one of those names.
const SLOT_VALUE_NONE = "none";
const SLOT_VALUE_CUSTOM = "custom";
const SLOT_VALUE_PREFIX = "slot:";

// ── Component ────────────────────────────────────────

const resolveInitialSlotValue = ({
  defaultSlotName,
  discoveredSlots,
  open,
  previewLoaded,
  reservedSlotNames,
  takenSlots,
}: {
  defaultSlotName: string | undefined;
  discoveredSlots: readonly string[];
  open: boolean;
  previewLoaded: boolean;
  reservedSlotNames: readonly string[];
  takenSlots: ReadonlySet<string>;
}): string | null => {
  if (!open) {
    return null;
  }
  const reserved = new Set(reservedSlotNames);
  if (defaultSlotName !== undefined && !reserved.has(defaultSlotName)) {
    return SLOT_VALUE_PREFIX + defaultSlotName;
  }
  if (!previewLoaded) {
    return null;
  }
  const firstUnfilled = discoveredSlots.find((slot) => !takenSlots.has(slot));
  return firstUnfilled === undefined
    ? SLOT_VALUE_NONE
    : SLOT_VALUE_PREFIX + firstUnfilled;
};

export const LinkClauseDialog = ({
  open,
  onOpenChange,
  templateId,
  defaultSlotName,
  reservedSlotNames,
}: LinkClauseDialogProps) => {
  const linkClause = useLinkTemplateClause(templateId);
  const t = useTranslations();
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const [selectedCategory, setSelectedCategory] = useState("");
  const [search, setSearch] = useState("");
  const [selectedClauseId, setSelectedClauseId] = useState<string | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(
    null,
  );
  // Variant whose body the preview pane shows while its option is highlighted;
  // null renders the pane empty (and is the "Standard (no variant)" row).
  const [previewVariantId, setPreviewVariantId] = useState<string | null>(null);
  // null = not yet initialized; the state machine below preselects the first
  // unfilled discovered slot once the template preview loads.
  const [slotValue, setSlotValue] = useState<string | null>(null);
  const [customSlotName, setCustomSlotName] = useState("");
  const [linking, setLinking] = useState(false);

  const catDataQuery = useQuery({
    ...clauseCategoriesOptions(activeOrganizationId),
    enabled: open,
  });
  const catDataView = queryView(catDataQuery);
  const catData = catDataView.type === "items" ? catDataView.items : undefined;
  const {
    data: clauseData,
    isLoading: clausesLoading,
    isError: clausesError,
  } = useQuery({
    ...allClausesOptions(activeOrganizationId),
    enabled: open,
  });

  // Slots discovered in the template document (clause markers
  // markers) and slots already taken by existing links.
  const previewDataQuery = useQuery({
    ...templatePreviewOptions(activeOrganizationId, templateId),
    enabled: open,
  });
  const previewDataView = queryView(previewDataQuery);
  const previewData =
    previewDataView.type === "items" ? previewDataView.items : undefined;
  const linksDataQuery = useQuery({
    ...templateClausesOptions(activeOrganizationId, templateId),
    enabled: open,
  });
  const linksDataView = queryView(linksDataQuery);
  const linksData =
    linksDataView.type === "items" ? linksDataView.items : undefined;

  const discoveredSlots =
    previewData && "clauseSlots" in previewData ? previewData.clauseSlots : [];
  // A slot is unavailable if a saved link already carries it OR a deferred
  // rename is about to claim it. Both read the same to the author (the slot is
  // spoken for), so they share the "already linked" presentation and block a
  // second link row for the same name.
  const takenSlots = new Set([
    ...(linksData && "links" in linksData
      ? linksData.links.flatMap((link) =>
          link.slotName === null ? [] : [link.slotName],
        )
      : []),
    ...reservedSlotNames,
  ]);

  const [lastOpen, setLastOpen] = useState(open);
  if (open !== lastOpen) {
    setLastOpen(open);
    if (!open) {
      setSlotValue(null);
      setCustomSlotName("");
    }
  }

  // Until the user owns the slot draft, initialize it from the explicit
  // default or from the first async-discovered unclaimed slot. Once non-null,
  // query refetches cannot overwrite the user's selection.
  const initialSlotValue = resolveInitialSlotValue({
    defaultSlotName,
    discoveredSlots,
    open,
    previewLoaded: previewData !== undefined,
    reservedSlotNames,
    takenSlots,
  });
  const slotInitKey = `${String(open)}\0${initialSlotValue ?? ""}`;
  const [prevSlotInitKey, setPrevSlotInitKey] = useState<string | null>(null);
  if (prevSlotInitKey !== slotInitKey) {
    setPrevSlotInitKey(slotInitKey);
    if (slotValue === null && initialSlotValue !== null) {
      setSlotValue(initialSlotValue);
    }
  }

  const categories =
    catData && "categories" in catData ? catData.categories : [];
  const clauses = clauseData && "items" in clauseData ? clauseData.items : [];

  // Variants of the currently selected clause, offered at link time.
  const variantsResultQuery = useResourceQuery({
    resourceReads: {
      resources: [RESOURCE_TYPE.CLAUSE, RESOURCE_TYPE.CLAUSE_VARIANT],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
      },
    },
    queryKey: ["clause-variants", selectedClauseId],
    queryFn: async ({ signal }) => {
      if (!selectedClauseId) {
        return { variants: [] };
      }
      const response = await api
        .clauses({ clauseId: toSafeId<"clause">(selectedClauseId) })
        .variants.get({ fetch: { signal } });
      if (response.error) {
        throw toAPIError(response.error);
      }
      if (response.data instanceof Response) {
        panic("Unexpected response shape");
      }
      return response.data;
    },
    enabled: open && selectedClauseId !== null,
  });
  const variantsResultView = queryView(variantsResultQuery);
  const variantsResult =
    variantsResultView.type === "items" ? variantsResultView.items : undefined;
  const variants =
    variantsResult && "variants" in variantsResult
      ? variantsResult.variants
      : [];
  const previewVariant = variants.find((v) => v.id === previewVariantId);

  const filtered = filterClauseLinkCandidates({
    clauses,
    selectedCategory,
    search,
  });

  const resolveSlotName = (): string | undefined => {
    if (slotValue === SLOT_VALUE_CUSTOM) {
      const trimmed = customSlotName.trim();
      return trimmed === "" ? undefined : trimmed;
    }
    if (slotValue?.startsWith(SLOT_VALUE_PREFIX)) {
      return slotValue.slice(SLOT_VALUE_PREFIX.length);
    }
    return undefined;
  };

  // Whether the chosen slot name is already spoken for (a saved link or a
  // deferred rename). Discovered options are disabled, but a preselected
  // default or a hand-typed custom name can still resolve to a taken slot.
  const resolvedSlotName = resolveSlotName();
  const slotUnavailable =
    resolvedSlotName !== undefined && takenSlots.has(resolvedSlotName);

  // No useCallback: React Compiler handles memoization, and the
  // closure depends on half the dialog state anyway.
  const handleLink = async () => {
    if (
      !selectedClauseId ||
      slotUnavailable ||
      previewDataView.type !== "items" ||
      linksDataView.type !== "items" ||
      variantsResultView.type !== "items"
    ) {
      return;
    }

    setLinking(true);

    const body: ClauseLink = { clauseId: toSafeId<"clause">(selectedClauseId) };
    if (selectedVariantId) {
      body.variantId = toSafeId<"clauseVariant">(selectedVariantId);
    }
    const slotName = resolveSlotName();
    if (slotName !== undefined) {
      body.slotName = slotName;
    }

    const linked = await Result.tryPromise(async () => await linkClause(body));

    setLinking(false);

    if (linked.isErr()) {
      notifyUserError(linked.error.cause, t("clauses.linkFailed"), {
        description: userErrorFromThrown(
          linked.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    stellaToast.add({
      type: "success",
      title: t("clauses.linked"),
    });

    setSelectedClauseId(null);
    setSelectedVariantId(null);
    setSearch("");
    onOpenChange(false);
  };

  const resolveLinkClauseDisabledReason = () => {
    if (linking) {
      return t("clauses.linking");
    }
    if (!selectedClauseId) {
      return t("clauses.selectClauseToLink");
    }
    if (slotUnavailable) {
      return t("clauses.chooseUnusedSlot");
    }
    if (
      previewDataView.type === "error" ||
      linksDataView.type === "error" ||
      variantsResultView.type === "error"
    ) {
      return t("common.loadFailed");
    }
    return t("common.loading");
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="sm:max-w-lg">
        <DialogFormState
          dirty={
            selectedClauseId !== null ||
            selectedVariantId !== null ||
            slotValue !== null ||
            customSlotName !== ""
          }
          onDiscard={() => {
            setSelectedClauseId(null);
            setSelectedVariantId(null);
            setSlotValue(null);
            setCustomSlotName("");
          }}
        />
        <DialogHeader>
          <DialogTitle>{t("clauses.linkClause")}</DialogTitle>
        </DialogHeader>
        <DialogPanel className="grid gap-4">
          <QueryViewFeedback view={catDataView} />
          <QueryViewFeedback view={previewDataView} />
          <QueryViewFeedback view={linksDataView} />
          {selectedClauseId !== null && (
            <QueryViewFeedback view={variantsResultView} />
          )}
          <div className="flex gap-2">
            <div className="relative flex-1">
              <SearchIcon className="text-muted-foreground absolute start-2.5 top-2.5 size-4" />
              <Input
                aria-label={t("clauses.searchClauses")}
                className="ps-8"
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("clauses.searchClauses")}
                value={search}
              />
            </div>
            <Select
              onValueChange={(value: string | null) =>
                setSelectedCategory(value ?? "")
              }
              value={selectedCategory}
            >
              <SelectTrigger
                aria-label={t("common.category")}
                className="w-auto"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">{t("clauses.allClauses")}</SelectItem>
                {categories.map((cat) => (
                  <SelectItem dir="auto" key={cat.id} value={cat.id}>
                    {cat.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          <div className="max-h-64 overflow-y-auto rounded-lg border">
            {clausesLoading && (
              <p className="text-muted-foreground p-4 text-center text-sm">
                {t("clauses.loading")}
              </p>
            )}
            {clausesError && (
              <p className="text-muted-foreground p-4 text-center text-sm">
                {t("clauses.loadFailed")}
              </p>
            )}
            {!clausesLoading && !clausesError && filtered.length === 0 && (
              <p className="text-muted-foreground p-4 text-center text-sm">
                {t("clauses.noResults")}
              </p>
            )}
            <ul className="divide-y">
              {filtered.map((clause) => (
                <li key={clause.id}>
                  <Button
                    aria-pressed={selectedClauseId === clause.id}
                    onClick={() => {
                      setSelectedClauseId(clause.id);
                      setSelectedVariantId(null);
                    }}
                    className="w-full"
                    selected={selectedClauseId === clause.id}
                    variant="plain"
                  >
                    <span
                      className={cn(
                        "flex w-full items-center gap-3 px-4 py-2.5 text-start text-sm",
                        selectedClauseId === clause.id
                          ? "bg-muted"
                          : "hover:bg-muted-subtle",
                      )}
                    >
                      <TextQuoteIcon className="text-muted-foreground size-4 shrink-0" />
                      <TruncatedText className="flex-1 font-medium" dir="auto">
                        {clause.title}
                      </TruncatedText>
                      <span className="text-muted-foreground shrink-0 text-xs">
                        {t("common.versionLabel", {
                          version: String(clause.currentVersion),
                        })}
                      </span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </div>

          {selectedClauseId && variants.length > 0 && (
            <div className="grid gap-1">
              <span className="text-sm font-medium">
                {t("clauses.variant")}
              </span>
              <Select
                onValueChange={(value: string | null) =>
                  setSelectedVariantId(
                    value === null || value === "" ? null : value,
                  )
                }
                value={selectedVariantId ?? ""}
              >
                <SelectTrigger
                  aria-label={t("clauses.variant")}
                  className="w-full"
                >
                  <SelectValue placeholder={t("clauses.variantDefault")} />
                </SelectTrigger>
                <SelectPopup>
                  <MenuPreviewLayout
                    preview={
                      <PreviewPane>
                        {previewVariantId !== null && (
                          <VariantBodyPreview
                            body={previewVariant ? previewVariant.body : []}
                          />
                        )}
                      </PreviewPane>
                    }
                  >
                    <SelectItem
                      onFocus={() => setPreviewVariantId(null)}
                      onMouseEnter={() => setPreviewVariantId(null)}
                      value=""
                    >
                      {t("clauses.variantDefault")}
                    </SelectItem>
                    {variants.map((variant) => (
                      <SelectItem
                        key={variant.id}
                        onFocus={() => setPreviewVariantId(variant.id)}
                        onMouseEnter={() => setPreviewVariantId(variant.id)}
                        value={variant.id}
                      >
                        {variant.label}
                      </SelectItem>
                    ))}
                  </MenuPreviewLayout>
                </SelectPopup>
              </Select>
            </div>
          )}

          <div className="grid gap-1">
            <span className="text-sm font-medium">{t("clauses.slotName")}</span>
            <p className="text-muted-foreground text-xs">
              {t("clauses.slotHelp")}
            </p>
            <Select
              onValueChange={(value: string | null) =>
                setSlotValue(value ?? SLOT_VALUE_NONE)
              }
              value={slotValue ?? SLOT_VALUE_NONE}
            >
              <SelectTrigger
                aria-label={t("clauses.slotName")}
                className="w-full"
              >
                <SelectValue placeholder={t("clauses.slotNone")} />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={SLOT_VALUE_NONE}>
                  {t("clauses.slotNone")}
                </SelectItem>
                {discoveredSlots.map((slot) => {
                  const isTaken = takenSlots.has(slot);
                  return (
                    <SelectItem
                      disabled={isTaken}
                      key={slot}
                      value={SLOT_VALUE_PREFIX + slot}
                    >
                      {isTaken ? t("clauses.slotTaken", { slot }) : slot}
                    </SelectItem>
                  );
                })}
                <SelectItem value={SLOT_VALUE_CUSTOM}>
                  {t("clauses.slotCustom")}
                </SelectItem>
              </SelectPopup>
            </Select>
            {slotValue === SLOT_VALUE_CUSTOM && (
              <>
                <Input
                  aria-label={t("clauses.slotName")}
                  onChange={(e) => setCustomSlotName(e.target.value)}
                  placeholder={t("clauses.slotNamePlaceholder")}
                  value={customSlotName}
                />
                {/* slotUnavailable is an aliased condition, so its truth
                    already narrows resolvedSlotName to string here. */}
                {slotUnavailable && (
                  <p className="text-destructive text-xs">
                    {t("clauses.slotTaken", { slot: resolvedSlotName })}
                  </p>
                )}
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={
                  previewDataView.type !== "items" ||
                  linksDataView.type !== "items" ||
                  variantsResultView.type !== "items" ||
                  linking ||
                  !selectedClauseId ||
                  slotUnavailable
                }
                disabledReason={resolveLinkClauseDisabledReason()}
                onClick={() => {
                  detached(handleLink(), "link-clause-dialog.link");
                }}
              >
                {t("clauses.linkClause")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

// ── Variant preview ──────────────────────────────────

type ClauseBodyParagraphs = ComponentProps<typeof ClauseBody>["paragraphs"];

/** The highlighted variant's actual body text, scaled down to fit the pane;
 *  the same ClauseBody renderer the clause detail uses, so what the author
 *  previews is exactly what links. */
const VariantBodyPreview = ({ body }: { body: ClauseBodyParagraphs }) => {
  if (body.length === 0) {
    return null;
  }
  return (
    <div className="h-[133%] w-[133%] origin-top-left scale-75 text-xs [&_p]:text-xs">
      <ClauseBody paragraphs={body} />
    </div>
  );
};
