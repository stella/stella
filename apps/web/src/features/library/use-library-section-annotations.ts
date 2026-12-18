import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import type {
  ReaderAnnotationColor,
  ReaderAnnotationVisibility,
} from "@stll/api-contract/legal-reader-annotations";

import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import {
  libraryKeys,
  librarySectionAnnotationsOptions,
} from "@/features/library/library-queries";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";

type UseLibrarySectionAnnotationsOptions = {
  editionId: string;
  organizationId: string;
  sectionId: string | null;
};

const PLACEHOLDER_SECTION_ID = "00000000-0000-0000-0000-000000000000";

const patchLibraryAnnotationVisibilityRequest = async (
  editionId: string,
  annotationId: string,
  visibility: ReaderAnnotationVisibility,
) => {
  await invokeCapability(
    "library.editions.annotations.update",
    async (request) =>
      unwrapApiResponse(
        await api.library
          .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
          .annotations({
            annotationId: toSafeId<"legalReaderAnnotation">(annotationId),
          })
          .patch(
            {
              change: "visibility",
              visibility,
            },
            request,
          ),
      ),
  );
};

const deleteLibraryAnnotationRequest = async (
  editionId: string,
  annotationId: string,
) => {
  await invokeCapability(
    "library.editions.annotations.delete",
    async (request) =>
      unwrapApiResponse(
        await api.library
          .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
          .annotations({
            annotationId: toSafeId<"legalReaderAnnotation">(annotationId),
          })
          .delete(undefined, request),
      ),
  );
};

export const useLibrarySectionAnnotations = ({
  editionId,
  organizationId,
  sectionId,
}: UseLibrarySectionAnnotationsOptions) => {
  const queryClient = useQueryClient();
  const userId = useAuthenticatedUser().id;
  const submit = useIdempotentSubmit();
  const effectiveSectionId = sectionId ?? PLACEHOLDER_SECTION_ID;

  const annotationsQuery = useQuery(
    librarySectionAnnotationsOptions({
      organizationId,
      userId,
      editionId,
      sectionId: effectiveSectionId,
      enabled: sectionId !== null,
    }),
  );
  const annotationsView = queryView(annotationsQuery);

  const invalidate = async () => {
    if (sectionId === null) {
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: libraryKeys.sectionAnnotations(
        organizationId,
        userId,
        editionId,
        sectionId,
      ),
    });
  };

  const createAnnotationMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Creates a library section highlight or comment and invalidates libraryKeys.sectionAnnotations in onSuccess.",
    },
    mutationFn: async (
      input:
        | {
            kind: "highlight";
            color: ReaderAnnotationColor;
            spans: SelectionAnchor[];
            visibility: ReaderAnnotationVisibility;
          }
        | {
            kind: "comment";
            body: string;
            spans: SelectionAnchor[];
            visibility: ReaderAnnotationVisibility;
          },
    ) => {
      if (sectionId === null) {
        return panic("A library annotation requires an active section");
      }
      const body =
        input.kind === "highlight"
          ? {
              kind: "highlight" as const,
              color: input.color,
              style: "highlight" as const,
              visibility: input.visibility,
              spans: input.spans,
            }
          : {
              kind: "comment" as const,
              body: input.body,
              visibility: input.visibility,
              spans: input.spans,
            };
      await submit.run({
        operation: `library.annotations.${input.kind}:${editionId}:${sectionId}`,
        body,
        send: async (payload, replayRequest) =>
          await invokeCapability(
            "library.editions.annotations.create",
            async (request) =>
              unwrapApiResponse(
                await api.library
                  .editions({
                    editionId: toSafeId<"libraryEdition">(editionId),
                  })
                  .sections({
                    sectionId: toSafeId<"librarySection">(sectionId),
                  })
                  .annotations.post(payload, {
                    ...request,
                    headers: {
                      "Idempotency-Key":
                        replayRequest.headers["Idempotency-Key"],
                      ...request.headers,
                    },
                  }),
              ),
          ),
      });
    },
    onSuccess: invalidate,
    onError: (error) => {
      notifyUserError(error, "Failed to save annotation");
    },
  });

  const toggleVisibilityMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Updates library annotation visibility and invalidates libraryKeys.sectionAnnotations in onSuccess.",
    },
    mutationFn: async ({
      annotationId,
      visibility,
    }: {
      annotationId: string;
      visibility: ReaderAnnotationVisibility;
    }) => {
      await patchLibraryAnnotationVisibilityRequest(
        editionId,
        annotationId,
        visibility,
      );
    },
    onSuccess: invalidate,
    onError: (error) => {
      notifyUserError(error, "Failed to update visibility");
    },
  });

  const deleteMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Deletes a library annotation and invalidates libraryKeys.sectionAnnotations in onSuccess.",
    },
    mutationFn: async (annotationId: string) => {
      await deleteLibraryAnnotationRequest(editionId, annotationId);
    },
    onSuccess: invalidate,
    onError: (error) => {
      notifyUserError(error, "Failed to delete annotation");
    },
  });

  return {
    items: annotationsView.type === "items" ? annotationsView.items.items : [],
    view: annotationsView,
    createHighlight: (args: {
      color: ReaderAnnotationColor;
      spans: SelectionAnchor[];
      visibility: ReaderAnnotationVisibility;
    }) => createAnnotationMutation.mutate({ kind: "highlight", ...args }),
    createComment: async (args: {
      body: string;
      spans: SelectionAnchor[];
      visibility: ReaderAnnotationVisibility;
    }) =>
      Result.tryPromise(async () =>
        createAnnotationMutation.mutateAsync({ kind: "comment", ...args }),
      ),
    toggleVisibility: toggleVisibilityMutation.mutate,
    deleteAnnotation: deleteMutation.mutate,
    isPending:
      createAnnotationMutation.isPending ||
      toggleVisibilityMutation.isPending ||
      deleteMutation.isPending,
  };
};
