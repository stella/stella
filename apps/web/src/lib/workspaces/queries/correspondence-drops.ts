import { infiniteQueryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type {
  CorrespondenceDrop,
  CorrespondenceDropReason,
  CorrespondenceDropsPage,
} from "@stll/api-contract/correspondence";

import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { correspondenceKeys } from "./correspondence";

export const CORRESPONDENCE_DROP_REASON_LABELS = {
  unknown_recipient: "correspondence.drops.reasons.unknownRecipient",
  revoked_address: "correspondence.drops.reasons.revokedAddress",
  unauthorized_sender: "correspondence.drops.reasons.unauthorizedSender",
  authentication_failed: "correspondence.drops.reasons.authenticationFailed",
  message_too_large: "correspondence.drops.reasons.messageTooLarge",
  attachment_rejected: "correspondence.drops.reasons.attachmentRejected",
  malformed_message: "correspondence.drops.reasons.malformedMessage",
  check_unavailable: "correspondence.drops.reasons.checkUnavailable",
} as const satisfies Record<CorrespondenceDropReason, TranslationKey>;

export const CORRESPONDENCE_DROP_HINT_LABELS = {
  configure_sender_spf_dkim_dmarc: "correspondence.drops.authenticationHint",
} as const satisfies Record<
  NonNullable<CorrespondenceDrop["setupHint"]>,
  TranslationKey
>;

const DROP_PAGE_SIZE = 25;

export const correspondenceDropsOptions = (workspaceId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...correspondenceKeys.all(workspaceId),
        "drops",
        { limit: DROP_PAGE_SIZE },
      ],
      initialPageParam: stringCursorSeed(),
      queryFn: async ({
        pageParam,
        signal,
      }): Promise<CorrespondenceDropsPage> => {
        const response = await api
          .workspaces({ workspaceId })
          .correspondence.drops.get({
            query: {
              limit: DROP_PAGE_SIZE,
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
            fetch: { signal },
          });
        return unwrapApiResponse(response);
      },
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.CORRESPONDENCE],
      scope: { type: "workspace", workspaceId },
    },
  );
