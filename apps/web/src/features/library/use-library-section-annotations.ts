import { useQuery, useQueryClient } from "@tanstack/react-query";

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

type CreateLibraryAnnotationPayload = Parameters<
  ReturnType<
    ReturnType<typeof api.library.editions>["sections"]
  >["annotations"]["post"]
>[0];

const postLibrarySectionAnnotation = async (
  editionId: string,
  sectionId: string,
  payload: CreateLibraryAnnotationPayload,
  idempotencyKey: string,
) => {
  await invokeCapability(
    "library.editions.annotations.create",
    async (request) =>
      unwrapApiResponse(
        await api.library
          .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
          .sections({ sectionId: toSafeId<"librarySection">(sectionId) })
          .annotations.post(payload, {
            ...request,
            headers: {
              "Idempotency-Key": idempotencyKey,
              ...request.headers,
            },
          }),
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

  const createHighlightMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Creates a library section highlight and invalidates libraryKeys.sectionAnnotations in onSuccess.",
    },
    mutationFn: async ({
      color,
      spans,
      visibility,
    }: {
      color: ReaderAnnotationColor;
      spans: SelectionAnchor[];
      visibility: ReaderAnnotationVisibility;
    }) => {
      if (sectionId === null) {
        return;
      }
      const body = {
        kind: "highlight" as const,
        color,
        style: "highlight" as const,
        visibility,
        spans,
      };
      await submit.run({
        operation: `library.annotations.highlight:${editionId}:${sectionId}`,
        body,
        send: async (payload, replayRequest) => {
          await postLibrarySectionAnnotation(
            editionId,
            sectionId,
            payload,
            replayRequest.headers["Idempotency-Key"],
          );
        },
      });
    },
    onSuccess: invalidate,
    onError: (error) => {
      notifyUserError(error, "Failed to save highlight");
    },
  });

  const createCommentMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Creates a library section comment and invalidates libraryKeys.sectionAnnotations in onSuccess.",
    },
    mutationFn: async ({
      body,
      spans,
      visibility,
    }: {
      body: string;
      spans: SelectionAnchor[];
      visibility: ReaderAnnotationVisibility;
    }) => {
      if (sectionId === null) {
        return;
      }
      const payloadBody = {
        kind: "comment" as const,
        body,
        visibility,
        spans,
      };
      await submit.run({
        operation: `library.annotations.comment:${editionId}:${sectionId}`,
        body: payloadBody,
        send: async (payload, replayRequest) => {
          await postLibrarySectionAnnotation(
            editionId,
            sectionId,
            payload,
            replayRequest.headers["Idempotency-Key"],
          );
        },
      });
    },
    onSuccess: invalidate,
    onError: (error) => {
      notifyUserError(error, "Failed to save comment");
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
    createHighlight: createHighlightMutation.mutate,
    createComment: createCommentMutation.mutate,
    toggleVisibility: toggleVisibilityMutation.mutate,
    deleteAnnotation: deleteMutation.mutate,
    isPending:
      createHighlightMutation.isPending ||
      createCommentMutation.isPending ||
      toggleVisibilityMutation.isPending ||
      deleteMutation.isPending,
  };
};
