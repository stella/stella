import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type {
  DesignOptions,
  DocumentStarter,
  Stationery,
} from "@stll/api-contract/document-design";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { isInternalMemberRole } from "@stll/permissions";

import {
  requirePreviewBuffer,
  styleSetsKeys,
} from "@/features/style-sets/style-set-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { organizationSettingsKeys } from "@/queries/organization-settings-keys.logic";

type Preview = {
  organizationId: string;
  styleSetId: string | null;
  stationery: Stationery;
  starter?: DocumentStarter;
};
const previewKey = ({
  organizationId,
  styleSetId,
  stationery,
  starter,
}: Preview) => [
  ...styleSetsKeys.all(organizationId),
  "design",
  styleSetId,
  stationery,
  starter,
];

export const designPreviewOptions = ({
  organizationId,
  styleSetId,
  stationery,
  starter,
}: Preview) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: previewKey({
        organizationId,
        styleSetId,
        stationery,
        ...(starter ? { starter } : {}),
      }),
      queryFn: async ({ signal }) => {
        const response = await invokeAppOnlyWrite(
          "style-sets.preview-design",
          async () =>
            unwrapApiResponse(
              await api["style-sets"]["preview-design"].post(
                {
                  styleSetId:
                    styleSetId === null
                      ? null
                      : toSafeId<"styleSet">(styleSetId),
                  stationery,
                  ...(starter ? { starter } : {}),
                },
                { fetch: { signal } },
              ),
            ),
        );
        return requirePreviewBuffer(response);
      },
      gcTime: 0,
      retry: false,
    }),
    {
      resources: [RESOURCE_TYPE.STYLE_SET, RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

/** The organization's saved designs and letterheads, for its own members. */
export const documentDesignsOptions = ({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationSettingsKeys.documentDesigns({
        organizationId,
        userId,
      }),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"]["document-designs"].get({
            fetch: { signal },
          }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

type Removal = { type: "design" | "letterhead"; id: string };
type Change =
  | { type: "save"; name: string; options: DesignOptions; isDefault: boolean }
  | { type: "upload"; file: File; name: string }
  | { type: "remove"; item: Removal };

export const useDocumentDesigns = () => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const role = useQuery(roleOptions);
  const roleView = queryView(role);
  useQueryViewError(roleView, "useDocumentDesigns:role");
  const roleFailed = queryViewError(roleView) !== undefined;
  const canRead =
    !roleFailed &&
    roleView.type === "items" &&
    isInternalMemberRole(roleView.items);
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const query = useQuery({
    ...documentDesignsOptions({ organizationId, userId }),
    enabled: canRead,
    refetchOnMount: "always",
  });
  const view = queryView(query);
  useQueryViewError(view, "useDocumentDesigns:catalog");
  const catalog = canRead && view.type === "items" ? view.items : null;
  return {
    designs: catalog ? catalog.designs : [],
    letterheads: catalog ? catalog.letterheads : [],
    configured: catalog?.configured ?? false,
    canRead,
    roleFailed,
    roleView,
    view,
    canManage: canRead && canEdit,
    /** Nothing was read yet; `pending` also waits for what is read again. */
    opening:
      roleView.type === "pending" || (canRead && view.type === "pending"),
    pending:
      roleView.type === "pending" ||
      (canRead &&
        (view.type === "pending" ||
          (!query.isFetchedAfterMount && query.isFetching))),
    failed: roleFailed || (canRead && queryViewError(view) !== undefined),
    retry: async () => {
      if (roleFailed) {
        await role.refetch();
      } else if (canRead) {
        await query.refetch();
      }
    },
  };
};

export const useDocumentDesignWrites = () => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const queryKey = organizationSettingsKeys.documentDesigns({
    organizationId,
    userId,
  });
  const mutation = useResourceMutation({
    resource: {
      mutation: "updateDocumentDesigns",
      scope: { type: "organization" },
    },
    // These are PATCH-contract settings writes. They reject receipt headers.
    scope: { id: JSON.stringify(queryKey) },
    retry: false,
    mutationFn: async (change: Change) => {
      switch (change.type) {
        case "upload":
          return await invokeAppOnlyWrite(
            "organization-settings.document-designs.upload",
            async () =>
              unwrapApiResponse(
                await api["organization-settings"][
                  "document-designs"
                ].letterheads.post({ file: change.file, name: change.name }),
              ),
          );
        case "remove":
          return await invokeAppOnlyWrite(
            "organization-settings.document-designs.remove",
            async () =>
              unwrapApiResponse(
                await api["organization-settings"]["document-designs"].delete(
                  change.item,
                ),
              ),
          );
        case "save":
          return await invokeAppOnlyWrite(
            "organization-settings.document-designs.save",
            async () =>
              unwrapApiResponse(
                await api["organization-settings"]["document-designs"].post({
                  name: change.name,
                  options: change.options,
                  isDefault: change.isDefault,
                }),
              ),
          );
        default:
          change satisfies never;
          return panic("Unhandled design change");
      }
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const save = async (change: Exclude<Change, { type: "remove" }>) => {
    const result = await Result.tryPromise(
      async () => await mutation.mutateAsync(change),
    );
    if (Result.isOk(result)) {
      return true;
    }
    const error = result.error.cause;
    if (APIError.is(error) && error.status === 409) {
      notifyUserProblem("expected", t("styleSets.compose.duplicate"));
    } else {
      notifyUserError(error, t("errors.actionFailed"));
    }
    return false;
  };
  return {
    saving: mutation.isPending,
    saveDesign: async (
      name: string,
      options: DesignOptions,
      isDefault: boolean,
    ) => await save({ type: "save", name, options, isDefault }),
    uploadLetterhead: async (name: string, file: File) =>
      await save({ type: "upload", name, file }),
    /** Rejects on a failure, which the confirmation shows. */
    remove: async (item: Removal) =>
      await mutation.mutateAsync({ type: "remove", item }),
  };
};
