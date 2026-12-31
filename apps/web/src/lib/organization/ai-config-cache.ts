import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { APIError } from "@/lib/errors/api";
import {
  aiConfigKeys,
  aiConfigOptions,
} from "@/lib/organization/ai-config-queries";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";
import { readUnlessOffline } from "@/lib/react-query";

/** Whether a save was refused because the stored configuration changed. */
export const isAIConfigConflict = (error: unknown): boolean =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

/** The configuration as stored now, for the form a conflict refused. */
export const readAIConfigAgain = async (
  queryClient: QueryClient,
  organizationId: string,
): Promise<Result<OrganizationAIConfig, unknown>> =>
  await Result.tryPromise({
    try: async () =>
      await readUnlessOffline(
        async () =>
          await queryClient.query({
            ...aiConfigOptions({ organizationId }),
            staleTime: 0,
          }),
      ),
    catch: (error: unknown) => error,
  });

/**
 * Every organization-scoped view derived from the AI provider configuration.
 * Saving or deleting providers changes which chat models are selectable, so
 * the chat model options refetch alongside the configuration itself.
 */
export const invalidateAIConfigurationCaches = async (
  queryClient: QueryClient,
  organizationId: string,
): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: aiConfigKeys.byOrganization({ organizationId }),
    }),
    queryClient.invalidateQueries({
      queryKey: aiConfigKeys.availabilityByOrganization({ organizationId }),
    }),
    queryClient.invalidateQueries({
      queryKey: chatKeys.modelOptions(organizationId),
    }),
  ]);
};
