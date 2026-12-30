import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type { KnowledgeSource } from "@/features/knowledge/views/knowledge-seam";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { deletedOrGone, toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import {
  templateCategoriesOptions,
  templateDetailOptions,
  templatesOptions,
} from "@/lib/knowledge/queries";
import { openTemplateSource } from "@/lib/open-isolated-window";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";

/**
 * The organization's template library, read through the tenant queries. The
 * categories keep their full shape for the member category tools.
 */
const useTemplates = (
  organizationId: string,
  selectedCategoryId: string | null,
) => {
  const {
    data: templatesData,
    isPending,
    isError,
    isFetchNextPageError,
    refetch,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery(templatesOptions(organizationId, selectedCategoryId));
  const categoriesDataQuery = useQuery(
    templateCategoriesOptions(organizationId),
  );
  const categoriesDataView = queryView(categoriesDataQuery);
  useQueryViewError(categoriesDataView, "useTemplates:query");
  const categoriesData =
    categoriesDataView.type === "items" ? categoriesDataView.items : undefined;

  const templates = templatesData
    ? templatesData.pages.flatMap((page) => page.items)
    : [];
  const categories =
    categoriesData && "categories" in categoriesData
      ? categoriesData.categories
      : [];

  const status = ((): KnowledgeSource<"templates">["status"] => {
    if (isPending) {
      return "loading";
    }
    if (templatesData === undefined) {
      return "error";
    }
    return "ready";
  })();

  return {
    status,
    templates,
    categories,
    selectedCategoryId,
    hasNextPage,
    isFetchingNextPage,
    hasFailedRead: isError && templatesData !== undefined,
    fetchNextPage,
    retry: isFetchNextPageError ? fetchNextPage : refetch,
  };
};

const useTemplateDetail = (organizationId: string, templateId: string) =>
  useQuery(templateDetailOptions(organizationId, templateId));

/** Reads of the organization's templates. */
export const memberTemplatesSource = {
  useTemplates,
  useTemplateDetail,
};

type TemplateUpload = { file: File; name: string };
type TemplateFromStyleSet = { name: string; styleSetId: string };
type CatalogueInstall = { packId: string; templateSlug: string };

/** The organization's template writes. A refused write rejects. */
const useTemplateActions = () => {
  const submit = useIdempotentSubmit();
  const queryClient = useQueryClient();

  const upload = resourceMutation({
    mutation: "createTemplate",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (body: TemplateUpload) =>
      unwrapApiResponse(
        await submit.run({
          operation: "template-upload",
          body,
          send: async (payload, replay) =>
            await invokeCapability("templates.create", async (request) =>
              api.templates.put(payload, {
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
  const createBlank = resourceMutation({
    mutation: "createBlankTemplate",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (name: string) =>
      unwrapApiResponse(
        await submit.run({
          operation: "template-blank",
          body: { name },
          send: async (payload, replay) =>
            await invokeCapability("templates.blank.create", async (request) =>
              api.templates.blank.put(payload, {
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
  const createFromStyleSet = resourceMutation({
    mutation: "createTemplateFromStyleSet",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ name, styleSetId }: TemplateFromStyleSet) =>
      unwrapApiResponse(
        await submit.run({
          operation: "template-style-set",
          body: { name, styleSetId: toSafeId<"styleSet">(styleSetId) },
          send: async (payload, replay) =>
            await invokeCapability(
              "templates.from-style-set.create",
              async (request) =>
                api.templates["style-set"].put(payload, {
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
  const remove = resourceMutation({
    mutation: "deleteTemplate",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (templateId: string) =>
      await deletedOrGone("template_not_found", async () =>
        unwrapApiResponse(
          await invokeCapability("templates.delete", async (request) =>
            api.templates({ templateId }).delete(undefined, request),
          ),
        ),
      ),
  });
  /** Copies a catalogue template into the library, or reports the copy
   *  already there; the server binds the organization and checks the role. */
  const installFromCatalogue = resourceMutation({
    mutation: "installCatalogueTemplate",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ packId, templateSlug }: CatalogueInstall) =>
      unwrapApiResponse(
        await invokeCapability(
          "template-packs.installs.create",
          async (request) =>
            api["template-packs"]({ packId }).install.post(
              { templateSlugs: [templateSlug] },
              request,
            ),
        ),
      ),
  });

  return {
    discover: async (file: File) => api.templates.discover.post({ file }),
    upload,
    createBlank,
    createFromStyleSet,
    remove,
    installFromCatalogue,
  };
};

type DownloadTemplateSourceOptions = {
  templateId: string;
  fallback: string;
};

const downloadTemplateSource = async ({
  templateId,
  fallback,
}: DownloadTemplateSourceOptions) => {
  const { data, error } = await api
    .templates({ templateId: toSafeId<"template">(templateId) })
    .get();
  if (error) {
    notifyUserError(toAPIError(error), fallback, {
      feature: "template-source-download",
    });
    return;
  }
  openTemplateSource(data.download.downloadUrl, "template-source");
};

export const memberTemplatesActions = {
  useTemplateActions,
  downloadTemplateSource,
};
