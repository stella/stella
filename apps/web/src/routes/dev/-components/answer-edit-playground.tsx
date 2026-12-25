import { useState } from "react";

import { QueryClientProvider } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { Heading } from "@stll/ui/heading";

import type { AnswerEditProposal } from "@/features/chat/answer-edit/answer-edit-api";
import {
  AnswerEditNotice,
  AnswerEditPanel,
  AnswerEditProposalReview,
} from "@/features/chat/answer-edit/answer-edit-panel";
import { answerRevisionHistoryOptions } from "@/features/chat/answer-edit/answer-edit-queries";
import { AnswerFormattingControls } from "@/features/chat/answer-edit/answer-format-panel";
import { AnswerLinkForm } from "@/features/chat/answer-edit/answer-link-form";
import { AnswerRevisionHistoryContent } from "@/features/chat/answer-edit/answer-revision-history";
import { answerFormatAvailability } from "@/features/chat/answer-edit/markdown-format.logic";
import { FormattingProvider } from "@/i18n/formatting-context";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { createAppQueryClient } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";

import { answerEditStates } from "../-visual-metadata";

const PROSE_FORMATS = answerFormatAvailability({
  source: "Notice within thirty days.",
  start: 0,
  end: 6,
});
const CODE_FORMATS = answerFormatAvailability({
  source: "Notice `within` thirty days.",
  start: 8,
  end: 14,
});

const FIXTURE_USER = {
  id: "fixture-viewer",
  activeOrganizationId: "fixture-organization",
  email: "viewer@example.test",
  image: null,
  name: "Viewer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

export const AnswerEditPlayground = () => {
  const [queryClient] = useState(() => {
    const client = createAppQueryClient();
    client.setQueryData(
      answerRevisionHistoryOptions({
        activeOrganizationId: FIXTURE_USER.activeOrganizationId,
        userId: FIXTURE_USER.id,
        threadId: "fixture",
        messageId: "fixture",
        revision: 2,
      }).queryKey,
      {
        pages: [
          {
            items: [
              {
                id: toSafeId<"chatMessageRevision">("fixture-revision"),
                revision: 1,
                messageId: toSafeId<"chatMessage">("fixture"),
                threadId: toSafeId<"chatThread">("fixture"),
                workspaceId: null,
                createdBy: null,
                content: {
                  version: 3,
                  data: [
                    { type: "text", content: "Notice within thirty days." },
                  ],
                },
                createdAt: "2026-10-10T10:00:00Z",
                actorName: null,
                beforeText: "Notice within thirty days.",
                afterText: "**Notice within thirty days.**",
                edit: { type: "format", format: "bold", start: 0, end: 26 },
              },
            ],
            nextCursor: null,
            limit: 20,
          },
        ],
        pageParams: [undefined],
      },
    );
    return client;
  });
  const proposal = {
    replacement: "new text",
    content: { version: 3, data: [{ type: "text", content: "new text" }] },
    edit: {
      type: "ai_span",
      start: 0,
      end: 8,
      instruction: "Clarify",
      model: "fixture",
      keySource: "instance",
    },
    ranOn: { target: "cloud" },
  } as const satisfies AnswerEditProposal;
  return (
    <AuthenticatedUserProvider user={FIXTURE_USER}>
      <QueryClientProvider client={queryClient}>
        <FormattingProvider locale="en" timeZone="UTC">
          <div className="grid grid-cols-1 gap-4 p-6 sm:grid-cols-2">
            {answerEditStates.map((status) => (
              <section
                key={status}
                data-answer-edit-state={status}
                className="bg-popover text-popover-foreground space-y-3 rounded-md border p-3 shadow-md"
              >
                <Heading level={2} tone="muted" variant="note">
                  {status}
                </Heading>
                {(() => {
                  switch (status) {
                    case "instruction":
                      return (
                        <AnswerEditPanel
                          anchor={{
                            messageId: toSafeId<"chatMessage">("fixture"),
                            baseRevision: 0,
                            start: 0,
                            end: 8,
                            selectedSource: "old text",
                          }}
                          threadId="fixture"
                          disabled={false}
                          onCancel={() => undefined}
                          onAnswerEdited={acknowledgeAnswerEdit}
                          request={async () =>
                            await Promise.resolve(Result.ok(proposal))
                          }
                          accept={async () =>
                            await Promise.resolve(
                              Result.ok({ revision: 1, edited: true }),
                            )
                          }
                        />
                      );
                    case "requesting":
                    case "stale":
                      return (
                        <AnswerEditNotice
                          status={status}
                          onCancel={() => undefined}
                        />
                      );
                    case "proposal":
                    case "accepting":
                      return (
                        <AnswerEditProposalReview
                          original="The notice must arrive within a reasonable period."
                          replacement="The notice must arrive within 30 days."
                          status={status}
                          disabled={false}
                          onAccept={() => undefined}
                          onCancel={() => undefined}
                        />
                      );
                    default:
                      status satisfies never;
                      return panic(
                        `Unhandled answer-edit fixture: ${String(status)}`,
                      );
                  }
                })()}
              </section>
            ))}
            <section
              className="bg-popover space-y-3 rounded-md border p-3"
              data-answer-format-state="controls"
            >
              <AnswerFormattingControls
                availability={PROSE_FORMATS}
                disabled={false}
                onSelect={() => undefined}
              />
              <AnswerFormattingControls
                availability={CODE_FORMATS}
                disabled={false}
                onSelect={() => undefined}
              />
              <AnswerFormattingControls
                availability={PROSE_FORMATS}
                disabled={true}
                onSelect={() => undefined}
              />
              <AnswerLinkForm
                removal={{ status: "available" }}
                disabled={false}
                existingUrl="https://example.com"
                onAction={() => undefined}
                onCancel={() => undefined}
              />
            </section>
            <section
              className="bg-popover space-y-3 rounded-md border p-3"
              data-answer-format-state="proposal"
            >
              <AnswerEditPanel
                threadId="fixture"
                anchor={{
                  messageId: toSafeId<"chatMessage">("fixture"),
                  baseRevision: 1,
                  start: 0,
                  end: 8,
                  selectedSource: "old text",
                }}
                disabled={false}
                onCancel={() => undefined}
                onAnswerEdited={acknowledgeAnswerEdit}
                initialProposal={{
                  content: {
                    version: 3,
                    data: [{ type: "text", content: "**old text**" }],
                  },
                  replacement: "**old text**",
                  edit: { type: "format", format: "bold", start: 0, end: 8 },
                }}
                accept={async () =>
                  await Promise.resolve(
                    Result.ok({ revision: 2, edited: true }),
                  )
                }
              />
            </section>
            <section
              className="bg-popover rounded-md border p-3"
              data-answer-history-state="items"
            >
              <AnswerRevisionHistoryContent
                threadId="fixture"
                messageId="fixture"
                revision={2}
                disabled={false}
                enabled={false}
                onAnswerEdited={acknowledgeAnswerEdit}
              />
            </section>
          </div>
        </FormattingProvider>
      </QueryClientProvider>
    </AuthenticatedUserProvider>
  );
};

const acknowledgeAnswerEdit = async () => await Promise.resolve();
