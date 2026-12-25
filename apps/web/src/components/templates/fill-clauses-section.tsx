import { useState } from "react";

import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { TruncatedText } from "@stll/ui/truncated-text";

import { AiRewriteControl } from "@/components/ai-rewrite-control";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { ClauseBody } from "@/components/templates/clause-editor-types";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceQuery } from "@/lib/workspace-realtime";

type ClauseSlot = { patchKey: string; name: string; body: ClauseBody };

type FillClausesSectionProps = {
  templateId: string;
  /** Per-fill clause overrides, keyed by slot patch key. */
  overrides: Record<string, ClauseBody>;
  onChange: (overrides: Record<string, ClauseBody>) => void;
};

/** Lists the clauses a template inserts and lets the filler tweak each one with
 *  AI for this fill only (the edit rides along as a `clauseOverrides` entry; the
 *  stored clause is untouched). Renders nothing when the template has no
 *  resolvable clause slots. */
export const FillClausesSection = ({
  templateId,
  overrides,
  onChange,
}: FillClausesSectionProps) => {
  const t = useTranslations();

  const organizationId = useAuthenticatedUser().activeOrganizationId;

  const dataQuery = useResourceQuery({
    queryKey: ["template-clause-slots", organizationId, templateId],
    queryFn: async ({ signal }) => {
      const templateApi = api.templates({
        templateId: toSafeId<"template">(templateId),
      });

      const response = await templateApi["clause-slots"].get({
        fetch: { signal },
      });
      return unwrapApiResponse(response);
    },
    resourceReads: {
      // The template's file names the slots, and each shows its clause's text.
      resources: [
        RESOURCE_TYPE.TEMPLATE,
        RESOURCE_TYPE.TEMPLATE_CLAUSE,
        RESOURCE_TYPE.CLAUSE,
        RESOURCE_TYPE.CLAUSE_VARIANT,
        RESOURCE_TYPE.CLAUSE_VERSION,
      ],
      scope: { type: "organization", organizationId },
    },
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "FillClausesSection:query");
  const data = dataView.type === "items" ? dataView.items : undefined;

  const slots = data ? data.slots : [];
  if (slots.length === 0) {
    return <QueryViewFeedback view={dataView} />;
  }

  return (
    <section className="flex flex-col gap-2">
      <QueryViewFeedback view={dataView} />
      <Heading level={3} variant="label">
        {t("common.clauses")}
      </Heading>
      <ul className="flex flex-col gap-2">
        {slots.map((slot) => (
          <ClauseFillItem
            key={slot.patchKey}
            onChange={(body) =>
              onChange({ ...overrides, [slot.patchKey]: body })
            }
            onReset={() =>
              onChange(
                Object.fromEntries(
                  Object.entries(overrides).filter(
                    ([key]) => key !== slot.patchKey,
                  ),
                ),
              )
            }
            override={overrides[slot.patchKey]}
            slot={slot}
          />
        ))}
      </ul>
    </section>
  );
};

const bodyToText = (body: ClauseBody): string => {
  const lines: string[] = [];
  for (const paragraph of body) {
    if (paragraph.isDirective !== true) {
      lines.push(paragraph.text);
    }
  }
  return lines.join("\n").trim();
};

type ClauseFillItemProps = {
  slot: ClauseSlot;
  override: ClauseBody | undefined;
  onChange: (body: ClauseBody) => void;
  onReset: () => void;
};

const ClauseFillItem = ({
  slot,
  override,
  onChange,
  onReset,
}: ClauseFillItemProps) => {
  const t = useTranslations();
  const [adjusting, setAdjusting] = useState(false);

  const body = override ?? slot.body;
  const edited = override !== undefined;

  const handleAdjust = async (instruction: string) => {
    const trimmed = instruction.trim();
    if (trimmed === "") {
      return;
    }
    setAdjusting(true);
    const response = await api.clauses["ai-rewrite"].post({
      body,
      instruction: trimmed,
    });
    setAdjusting(false);
    if (response.error) {
      notifyUserError(toAPIError(response.error), t("ai.editWithAI"));
      return;
    }
    onChange(response.data.body);
  };

  return (
    <li className="rounded-md border p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <TruncatedText className="text-sm font-medium" dir="auto">
            {slot.name}
          </TruncatedText>
          {edited && (
            <span className="bg-muted text-muted-foreground text-3xs rounded-sm px-1.5 py-0.5 font-medium">
              {t("common.edited")}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {edited && (
            <Button onClick={onReset} size="xs" type="button" variant="ghost">
              {t("common.reset")}
            </Button>
          )}
          <AiRewriteControl
            isPending={adjusting}
            onRewrite={(instruction) => {
              detached(
                handleAdjust(instruction),
                "fill-clauses-section.adjust",
              );
            }}
          />
        </div>
      </div>
      <TruncatedText
        className="text-muted-foreground mt-2 text-xs whitespace-pre-wrap"
        lines={4}
        render={<p />}
      >
        {bodyToText(body)}
      </TruncatedText>
    </li>
  );
};
