import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { queryResultWithExpectedRefusal } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  type SkillBuild,
  threadSkillBuildOptions,
} from "@/lib/knowledge/skill-build-queries";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  changesOfEdit,
  type SkillBuildEdit,
} from "@/routes/knowledge/-member/skill-build/skill-build.logic";

const isVersionConflict = (error: unknown): error is APIError =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

type WriteEditArgs = {
  build: SkillBuild | null;
  edit: SkillBuildEdit;
  threadId: string;
};

/** The build after the edit; null when there was nothing to change. */
const writeEdit = async ({
  build,
  edit,
  threadId,
}: WriteEditArgs): Promise<SkillBuild | null> => {
  const changes = changesOfEdit(build, edit);
  if (changes === null) {
    return null;
  }
  if (build === null) {
    const created = await invokeAppOnlyWrite("skill-builds.create", async () =>
      unwrapApiResponse(
        await api["skill-builds"].post({
          mode: "stella",
          threadId: toSafeId<"chatThread">(threadId),
          country: changes.country,
          language: changes.language,
        }),
      ),
    );
    return created.build;
  }
  return await invokeAppOnlyWrite("skill-builds.update", async () =>
    unwrapApiResponse(
      await api["skill-builds"]({
        skillBuildId: toSafeId<"skillBuild">(build.id),
      }).patch({ ...changes, expectedUpdatedAt: build.updatedAt }),
    ),
  );
};

type UseSkillBuildEditOptions = {
  organizationId: string;
  threadId: string;
  userId: string;
};

/**
 * Writes the author's edits to the chat's build one after another, starting
 * the build with the first. When the chat changed the build meanwhile, the
 * edit is applied once more over that change instead of replacing it.
 */
export const useSkillBuildEdit = ({
  organizationId,
  threadId,
  userId,
}: UseSkillBuildEditOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const options = threadSkillBuildOptions(organizationId, userId, threadId);

  const writeOverLatest = resourceMutation({
    mutation: "editSkillBuild",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (edit: SkillBuildEdit) => {
      const current = await readUnlessOffline(
        async () => await queryClient.query(options),
      );
      const first = await queryResultWithExpectedRefusal({
        run: async () =>
          await writeEdit({ build: current.build, edit, threadId }),
        isExpectedRefusal: isVersionConflict,
      });
      if (Result.isOk(first)) {
        return first.value;
      }
      const latest = await readUnlessOffline(
        async () => await queryClient.query({ ...options, staleTime: 0 }),
      );
      return await writeEdit({ build: latest.build, edit, threadId });
    },
  });

  return useMutation({
    scope: { id: `skill-build-${threadId}` },
    mutationFn: writeOverLatest,
    onSuccess: (written) => {
      if (written !== null) {
        queryClient.setQueryData(options.queryKey, {
          build: written,
          chat: "build",
          defaults: null,
        });
      }
    },
    onError: (error) => {
      // An edit whose answer was lost may still have been stored.
      detached(
        queryClient.invalidateQueries({ queryKey: options.queryKey }),
        "skill-build-edit.refresh",
      );
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};
