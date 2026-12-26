import { useState } from "react";

import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { Field, FieldControl, FieldLabel } from "@stll/ui/field";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";

import { REGISTRY_DEFAULT_FORMAT } from "@/components/templates/registry-format-config";
import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { usePermissions } from "@/hooks/use-permissions";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { stringCursorSeed } from "@/lib/infinite-query";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import type { SafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const FORMAT_PAGE_SIZE = 25;
const FORMAT_NAME_MAX_LENGTH = 120;
const BUILT_IN_FORMAT_ID = "built-in";
type FormatId = SafeId<"templateLookupFormat">;

export const companyFormatKeys = {
  list: ({
    organizationId,
    registry,
    userId,
  }: {
    organizationId: string;
    registry: LookupRegistryOption["slug"];
    userId: string;
  }) => ["company-output-formats", organizationId, userId, registry] as const,
};

export const useCompanyFormatLibrary = ({
  registry,
  draftFormat,
  onSelect,
}: {
  registry: LookupRegistryOption["slug"];
  draftFormat: string | null;
  onSelect: (format: string) => void;
}) => {
  const submit = useIdempotentSubmit();
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const canCreate = usePermissions({ template: ["create"] });
  const canUpdate = usePermissions({ template: ["update"] });
  const [name, setName] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const queryKey = companyFormatKeys.list({
    organizationId: activeOrganizationId,
    registry,
    userId,
  });
  const saved = useInfiniteQuery(
    resourceQueryOptions(
      infiniteQueryOptions({
        queryKey,
        staleTime: ROUTE_QUERY_STALE_TIME_MS,
        queryFn: async ({ pageParam, signal }) =>
          unwrapApiResponse(
            await api.templates["lookup-formats"].get({
              query: {
                registry,
                limit: FORMAT_PAGE_SIZE,
                ...(pageParam !== undefined && { cursor: pageParam }),
              },
              fetch: { signal },
            }),
          ),
        initialPageParam: stringCursorSeed(),
        getNextPageParam: (page) => page.nextCursor ?? undefined,
      }),
      {
        resources: [RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT],
        scope: { type: "organization", organizationId: activeOrganizationId },
      },
    ),
  );
  const firstPage = saved.data?.pages.at(0);
  const defaultFormat = firstPage?.defaultFormat ?? null;
  const userDefaultFormat = firstPage?.userDefaultFormat ?? null;
  const pageFormats = saved.data
    ? saved.data.pages.flatMap((page) => page.items)
    : [];
  // Both defaults come back whole, so either is selectable even when its row
  // sits on a page the picker has not fetched. They lead the list in the order
  // they take effect, and the same row chosen twice is listed once.
  const pinned: typeof pageFormats = [];
  for (const candidate of [userDefaultFormat, defaultFormat]) {
    if (candidate && !pinned.some((item) => item.id === candidate.id)) {
      pinned.push(candidate);
    }
  }
  const pinnedIds = new Set(pinned.map((item) => item.id));
  const formats = [
    ...pinned,
    ...pageFormats.filter((item) => !pinnedIds.has(item.id)),
  ];
  const effectiveDefault = userDefaultFormat ?? defaultFormat;
  const format =
    draftFormat ??
    effectiveDefault?.format ??
    REGISTRY_DEFAULT_FORMAT[registry];
  const selected = formats.find(
    (item) =>
      item.id === (selectedId ?? effectiveDefault?.id) &&
      item.format === format,
  );
  const builtIn = !selected && format === REGISTRY_DEFAULT_FORMAT[registry];
  const choose = (id: string | null) => {
    if (id === BUILT_IN_FORMAT_ID) {
      setSelectedId(BUILT_IN_FORMAT_ID);
      onSelect(REGISTRY_DEFAULT_FORMAT[registry]);
      return;
    }
    const item = formats.find((candidate) => candidate.id === id);
    if (item) {
      setSelectedId(item.id);
      onSelect(item.format);
    }
  };
  const onError = (error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "useCompanyFormatLibrary:failure",
      scope: { type: "handler", handlerId: "useCompanyFormatLibrary:failure" },
    });
    notifyUserError(error, t("templates.saveFailed"));
  };
  const saveFormat = resourceMutation({
    mutation: "createTemplateLookupFormat",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (draft: { name: string; format: string }) =>
      unwrapApiResponse(
        await submit.run({
          operation: "lookup-format-create",
          body: { registry, ...draft },
          send: async (body, replay) =>
            await invokeCapability(
              "templates.lookup-formats.create",
              async (request) =>
                api.templates["lookup-formats"].post(body, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
            ),
        }),
      ),
  });
  const saveDefault = resourceMutation({
    mutation: "setTemplateLookupFormatDefault",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (formatId: FormatId | null) =>
      unwrapApiResponse(
        await invokeCapability(
          "templates.lookup-formats.default.update",
          async (request) =>
            api.templates["lookup-formats"].default.post(
              { registry, formatId },
              request,
            ),
        ),
      ),
  });
  const saveMyDefault = resourceMutation({
    mutation: "setOwnTemplateLookupFormatDefault",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (formatId: FormatId | null) =>
      unwrapApiResponse(
        await invokeCapability(
          "templates.lookup-formats.my-default.update",
          async (request) =>
            api.templates["lookup-formats"]["my-default"].post(
              { registry, formatId },
              request,
            ),
        ),
      ),
  });
  // One default is chosen out of these formats, so their saves share an order.
  const scope = { id: `lookup-formats:${activeOrganizationId}:${registry}` };
  const create = useMutation({
    scope,
    mutationFn: saveFormat,
    onSuccess: (item) => {
      setSelectedId(item.id);
      onSelect(item.format);
      setName("");
      stellaToast.success(t("templates.lookupFormatSaved"));
    },
    onError,
  });
  const setDefault = useMutation({
    scope,
    mutationFn: saveDefault,
    onSuccess: () => {
      stellaToast.success(t("templates.lookupFormatSaved"));
    },
    onError,
  });
  // No permission gate: a personal default changes nothing a colleague sees.
  const setMyDefault = useMutation({
    scope,
    mutationFn: saveMyDefault,
    onSuccess: () => {
      stellaToast.success(t("templates.lookupFormatSaved"));
    },
    onError,
  });
  return {
    saved,
    formats,
    defaultFormat,
    userDefaultFormat,
    selected,
    builtIn,
    format,
    choose,
    create,
    setDefault,
    setMyDefault,
    name,
    setName,
    canCreate,
    canUpdate,
  };
};

type CompanyFormatLibraryProps = {
  library: ReturnType<typeof useCompanyFormatLibrary>;
};

export const CompanyFormatPicker = ({ library }: CompanyFormatLibraryProps) => {
  const t = useTranslations();
  return (
    <Select
      value={
        library.selected?.id ?? (library.builtIn ? BUILT_IN_FORMAT_ID : null)
      }
      onValueChange={library.choose}
    >
      <SelectTrigger
        aria-label={t("templates.savedLookupFormats")}
        className="max-w-64"
        disabled={library.saved.isPending}
        variant="text"
      >
        <SelectValue placeholder={t("templates.fieldLookupFormatTemplate")} />
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={BUILT_IN_FORMAT_ID}>
          {t("templates.builtInLookupFormat")}
        </SelectItem>
        {library.formats.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            {item.name}
            {item.id === library.defaultFormat?.id && (
              <span className="text-muted-foreground ms-2 text-xs">
                {t("templates.defaultLookupFormat")}
              </span>
            )}
            {/* Only where the two disagree: labelling one row twice says
                nothing the organization badge has not already said. */}
            {item.id === library.userDefaultFormat?.id &&
              item.id !== library.defaultFormat?.id && (
                <span className="text-muted-foreground ms-2 text-xs">
                  {t("templates.myDefaultLookupFormat")}
                </span>
              )}
          </SelectItem>
        ))}
        {library.saved.hasNextPage && (
          <Button
            variant="ghost"
            disabled={library.saved.isFetchingNextPage}
            disabledReason={t("caseLaw.loadingMore")}
            onClick={() =>
              detached(
                library.saved.fetchNextPage(),
                "company-formats.load-more",
              )
            }
          >
            {t("common.loadMore")}
          </Button>
        )}
      </SelectPopup>
    </Select>
  );
};

export const CompanyFormatLibrary = ({
  library,
}: CompanyFormatLibraryProps) => {
  const t = useTranslations();
  const isDefault = library.selected
    ? library.selected.id === library.defaultFormat?.id
    : library.builtIn && library.defaultFormat === null;
  // The built-in entry is how a personal default is given up, so its button
  // clears rather than sets; with nothing to clear it has nothing to do.
  const isMyDefault =
    library.selected !== undefined &&
    library.selected.id === library.userDefaultFormat?.id;
  const clearsMyDefault = library.builtIn;
  // Translated per branch: a key union handed to `t` is too wide to type.
  const myDefaultLabel = (() => {
    if (isMyDefault) {
      return t("templates.myDefaultLookupFormat");
    }
    return clearsMyDefault
      ? t("templates.clearMyLookupFormatDefault")
      : t("templates.useAsMyLookupFormatDefault");
  })();
  const choosable = library.selected !== undefined || library.builtIn;
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground text-xs">
        {t("templates.lookupFormatsSharedHint")}
      </p>
      {choosable && (
        <div className="flex flex-wrap gap-2">
          {library.canUpdate && (
            <Button
              size="sm"
              variant="outline"
              disabled={isDefault || library.setDefault.isPending}
              disabledReason={
                library.setDefault.isPending
                  ? t("common.saving")
                  : t("templates.lookupOrganizationDefaultUnchanged")
              }
              onClick={() =>
                library.setDefault.mutate(library.selected?.id ?? null)
              }
            >
              {isDefault
                ? t("templates.defaultLookupFormat")
                : t("billing.rates.setAsDefault")}
            </Button>
          )}
          {/* Ungated: this is the caller's own preference, not the firm's. */}
          <Button
            size="sm"
            variant="outline"
            disabled={
              isMyDefault ||
              (clearsMyDefault && library.userDefaultFormat === null) ||
              library.setMyDefault.isPending
            }
            disabledReason={
              library.setMyDefault.isPending
                ? t("common.saving")
                : t("templates.lookupPersonalDefaultUnchanged")
            }
            onClick={() =>
              library.setMyDefault.mutate(library.selected?.id ?? null)
            }
          >
            {myDefaultLabel}
          </Button>
        </div>
      )}
      {library.canCreate && (
        <div className="flex items-end gap-2">
          <Field className="min-w-0 flex-1">
            <FieldLabel>{t("templates.fieldLookupFormatKey")}</FieldLabel>
            <FieldControl
              render={
                <Input
                  value={library.name}
                  onChange={(event) => library.setName(event.target.value)}
                  maxLength={FORMAT_NAME_MAX_LENGTH}
                  disabled={library.create.isPending}
                />
              }
            />
          </Field>
          <Button
            disabled={
              library.create.isPending ||
              library.name.trim() === "" ||
              library.format.trim() === ""
            }
            disabledReason={
              library.create.isPending
                ? t("common.saving")
                : t("templates.enterLookupFormatDetails")
            }
            onClick={() =>
              library.create.mutate({
                name: library.name.trim(),
                format: library.format,
              })
            }
          >
            {t("common.save")}
          </Button>
        </div>
      )}
    </div>
  );
};
