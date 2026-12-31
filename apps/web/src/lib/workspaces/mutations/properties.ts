import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { PropertyContentType } from "@/lib/api-contract";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { toSafeId } from "@/lib/safe-id";
import type {
  PropertyDependency,
  SelectPropertyOption,
  WorkspaceProperty,
} from "@/lib/types";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { propertiesKeys } from "@/lib/workspaces/queries/properties";

type CreatePropertyDependency = {
  dependsOnPropertyId: string;
  condition: PropertyDependency["condition"];
};

/** A record column is configured through its source, not a bare type. */
type CreatablePropertyContentType = Exclude<PropertyContentType, "record">;

type CreatePropertyVars = {
  name: string;
  contentType: CreatablePropertyContentType;
  toolType?: "ai-model" | "manual-input";
  prompt?: string;
  dependencies?: CreatePropertyDependency[];
  options?: SelectPropertyOption[];
  fallback?: string | null;
};

export const useCreateProperty = ({ workspaceId }: { workspaceId: string }) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    idempotencyScope: workspaceId,
    mutationFn: async (
      {
        name,
        contentType,
        toolType,
        prompt,
        dependencies,
        options,
        fallback,
      }: CreatePropertyVars,
      request,
    ) => {
      const response = await api
        .properties({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .put(
          {
            name,
            contentType,
            ...(toolType ? { toolType } : {}),
            ...(prompt === undefined ? {} : { prompt }),
            ...(dependencies && dependencies.length > 0
              ? {
                  dependencies: dependencies.map((dep) => ({
                    dependsOnPropertyId: toSafeId<"property">(
                      dep.dependsOnPropertyId,
                    ),
                    condition: dep.condition,
                  })),
                }
              : {}),
            ...(options && options.length > 0 ? { options } : {}),
            ...(fallback !== undefined ? { fallback } : {}),
          },
          request,
        );

      return unwrapApiResponse(response);
    },
    onSuccess: async () => {
      // Reflect the actor's own write immediately instead of waiting on
      // the server-pushed SSE invalidation round-trip; SSE remains the
      // path that propagates the change to other users' tabs.
      await queryClient.invalidateQueries({
        queryKey: propertiesKeys.all(workspaceId),
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateProperty:failure",
        scope: { type: "handler", handlerId: "useCreateProperty:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

export type CreatePropertySpec = {
  name: string;
  contentType: CreatablePropertyContentType;
  toolType?: "ai-model" | "manual-input";
  prompt?: string;
  dependencies?: CreatePropertyDependency[];
  options?: SelectPropertyOption[];
  fallback?: string | null;
};

export const useCreatePropertiesBatch = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    idempotencyScope: workspaceId,
    mutationFn: async ({ items }: { items: CreatePropertySpec[] }, request) => {
      const response = await api
        .properties({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .batch.put(
          {
            items: items.map((item) => ({
              name: item.name,
              contentType: item.contentType,
              ...(item.toolType ? { toolType: item.toolType } : {}),
              ...(item.prompt === undefined ? {} : { prompt: item.prompt }),
              ...(item.dependencies && item.dependencies.length > 0
                ? {
                    dependencies: item.dependencies.map((dep) => ({
                      dependsOnPropertyId: toSafeId<"property">(
                        dep.dependsOnPropertyId,
                      ),
                      condition: dep.condition,
                    })),
                  }
                : {}),
              ...(item.options && item.options.length > 0
                ? { options: item.options }
                : {}),
              ...(item.fallback !== undefined
                ? { fallback: item.fallback }
                : {}),
            })),
          },
          request,
        );

      return unwrapApiResponse(response);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: propertiesKeys.all(workspaceId),
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreatePropertiesBatch:failure",
        scope: {
          type: "handler",
          handlerId: "useCreatePropertiesBatch:failure",
        },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type UpdatePropertyVars = {
  expectedUpdatedAt: string;
  workspaceId: string;
  propertyId: string;
  name: string;
  // A record column's shape is set through its source; the update endpoint
  // takes scalar content only.
  content: Exclude<WorkspaceProperty["content"], { type: "record" }>;
  // Verdict columns are system-computed and read-only; the update endpoint only
  // accepts manual/AI tools, so excluding it here makes editing one a compile
  // error rather than a runtime rejection.
  tool: Exclude<WorkspaceProperty["tool"], { type: "playbook-verdict" }>;
  /** Whether the editor says the whole failure where it stands, not a toast. */
  showInPlace?: (error: Error) => boolean;
};

export const useUpdateProperty = () => {
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "updateProperty" },
    // The rename field closes before the answer; see offline-writes.test.ts.
    networkMode: "online",
    mutationFn: async ({
      workspaceId,
      propertyId,
      name,
      content,
      tool,
      expectedUpdatedAt,
    }: UpdatePropertyVars) => {
      const response = await api
        .properties({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .property({ propertyId: toSafeId<"property">(propertyId) })
        .post({
          expectedUpdatedAt,
          name,
          content,
          tool:
            tool.type === "ai-model"
              ? {
                  ...tool,
                  dependencies: tool.dependencies.map((dependency) => ({
                    ...dependency,
                    dependsOnPropertyId: toSafeId<"property">(
                      dependency.dependsOnPropertyId,
                    ),
                  })),
                }
              : tool,
        });

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onError: (error, { showInPlace }) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateProperty:failure",
        scope: { type: "handler", handlerId: "useUpdateProperty:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"), {
        showInPlace: () => showInPlace?.(error) ?? false,
      });
    },
  });
};

type SuggestPromptVars = {
  workspaceId: string;
  name: string;
  /** The kinds a model fills: a file is uploaded, a person picked. */
  contentType: Exclude<PropertyContentType, "file" | "person" | "record">;
  options?: { value: string }[];
  currentPrompt?: string;
  instruction: string;
};

/** One drafted or refined extraction prompt for a matter's column. */
export const suggestPropertyPrompt = async ({
  workspaceId,
  name,
  contentType,
  options,
  currentPrompt,
  instruction,
}: SuggestPromptVars) => {
  const propertiesApi = api.properties({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  return unwrapApiResponse(
    await propertiesApi["suggest-prompt"].post({
      name,
      contentType,
      instruction,
      ...(options && options.length > 0
        ? { options: options.map((o) => ({ value: o.value })) }
        : {}),
      ...(currentPrompt && currentPrompt.length > 0 ? { currentPrompt } : {}),
    }),
  );
};

export const useSuggestPrompt = () => {
  const analytics = useAnalytics();
  const t = useTranslations();

  return useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Drafts a column extraction prompt without storing or changing cached resources.",
    },
    mutationFn: suggestPropertyPrompt,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useSuggestPrompt:failure",
        scope: { type: "handler", handlerId: "useSuggestPrompt:failure" },
      });
      notifyUserError(error, t("workspaces.properties.autoPromptFailed"));
    },
  });
};

type DeletePropertyVars = {
  workspaceId: string;
  propertyId: string;
};

export const useDeleteProperty = () => {
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "deleteProperty" },
    mutationFn: async ({ workspaceId, propertyId }: DeletePropertyVars) => {
      const response = await api
        .properties({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .property({ propertyId: toSafeId<"property">(propertyId) })
        .delete({});

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDeleteProperty:failure",
        scope: { type: "handler", handlerId: "useDeleteProperty:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};
