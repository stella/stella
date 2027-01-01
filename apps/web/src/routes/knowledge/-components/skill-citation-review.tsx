import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { Heading } from "@stll/ui/heading";
import { NewTabIcon, XIcon } from "@stll/ui/icons";
import { Quote } from "@stll/ui/prose";
import { ScrollArea } from "@stll/ui/scroll-area";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { skillCitationReviewOptions } from "@/lib/knowledge/skill-build-queries";
import { toSafeId } from "@/lib/safe-id";
import {
  createStatuteLinkTarget,
  isPublicStatutePageCountry,
} from "@/lib/statutes/statute-route";
import { resourceMutation } from "@/lib/workspace-realtime";

import { SkillCitationText } from "./skill-citation-text";

type Review = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof skillCitationReviewOptions>["queryFn"]>
    >
  >["review"]
>;
type Item = Review["items"][number];

const CitationTitle = ({ item }: { item: Item }) => {
  const t = useTranslations();
  const { citation, source } = item;
  if (!source || !isPublicStatutePageCountry(source.country.toLowerCase())) {
    return <bdi>{citation}</bdi>;
  }
  const target = createStatuteLinkTarget({ ...source, slug: null });
  return (
    <Link
      {...target}
      target="_blank"
      rel="noopener noreferrer"
      hash={source.anchor}
      className="hover:underline"
    >
      <bdi>{citation}</bdi>{" "}
      <NewTabIcon className="text-muted-foreground inline size-3.5" />
      <span className="sr-only"> {t("common.openInNewTab")}</span>
    </Link>
  );
};

export const SkillCitationReview = ({
  skillId,
  review,
  name,
  onClose,
  onEdit,
}: {
  onEdit: (path: string) => void;
  skillId: string;
  review: Review;
  name: string;
  onClose: () => void;
}) => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const t = useTranslations("knowledge.agentSkills.citationReview");
  const labels = useTranslations();
  const phone = useIsMobile();
  const [history, showHistory] = useState(false);
  const [recent, setRecent] = useState<string | null>(null);
  const [position, setPosition] = useState(0);
  const cache = useQueryClient();
  const options = skillCitationReviewOptions(activeOrganizationId, id, skillId);
  const format = useFormatter();
  const writeDecision = resourceMutation({
    mutation: "decideSkillCitation",
    queryClient: cache,
    scope: { type: "organization" },
    mutationFn: async (body: {
      key: string;
      checked: boolean;
      expectedCopyVersion: string;
    }) =>
      await invokeAppOnlyWrite(
        "skill-builds.skills.citation-review.create",
        async () => {
          const skill = api["skill-builds"].skills({
            skillId: toSafeId<"agentSkill">(skillId),
          });
          return unwrapApiResponse(await skill["citation-review"].post(body));
        },
      ),
  });
  const decide = useMutation({
    mutationFn: writeDecision,
    onSuccess: ({ checkedAt }) => setRecent(checkedAt),
    onError: (error) => notifyUserError(error, t("failed")),
    // Wait for the next key before enabling another decision.
    onSettled: async () =>
      await cache.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
      }),
  });
  const remaining = review.items.filter((item) => item.checkedAt === null);
  const checked = review.items.filter((item) => item.checkedAt !== null);
  const current = position < remaining.length ? position : 0;
  const active = remaining.at(current);
  const last = recent
    ? checked.find((item) => item.checkedAt === recent)
    : undefined;
  const focus = active ?? last ?? checked.at(0);
  const file = review.files.find((f) => f.path === focus?.path);
  const title =
    review.open === 0 ? t("done") : t("pending", { count: review.open });
  const decideButton = (item: Item) => (
    <Button
      variant={item.checkedAt ? "ghost" : "outline"}
      disabled={decide.isPending}
      disabledReason={labels("common.saving")}
      onClick={() =>
        decide.mutate({
          checked: item.checkedAt === null,
          key: item.key,
          expectedCopyVersion: review.copyVersion,
        })
      }
    >
      {item.checkedAt ? labels("common.undo") : t("mark")}
    </Button>
  );
  const attribution = (item: Item) => (
    <div className="flex items-center justify-between gap-2">
      <p className="text-muted-foreground text-sm">
        {item.checkedAt &&
          t("by", {
            name,
            date: format.dateTime(new Date(item.checkedAt), {
              dateStyle: "long",
            }),
          })}
      </p>
      {review.canCheck && decideButton(item)}
    </div>
  );
  const side = (
    <div className="flex min-w-0 flex-col gap-6 wrap-anywhere">
      {active && (
        <>
          <div className="flex flex-col gap-3">
            <Heading level={3} variant="label" className="max-sm:order-last">
              <CitationTitle item={active} />
            </Heading>
            <p className="text-base leading-relaxed">
              <bdi>{active.sentence}</bdi>
            </p>
          </div>
          {active.wording ? (
            <div className="space-y-2">
              <Heading level={3} variant="label">
                {t("source")}
              </Heading>
              <Quote variant="review">
                <bdi>{active.wording}</bdi>
              </Quote>
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">{t("missing")}</p>
          )}
          {review.canCheck && (
            <div className="grid grid-cols-2 gap-2">
              {decideButton(active)}
              <Button
                className="w-full"
                variant="outline"
                onClick={() => {
                  onClose();
                  onEdit(active.path);
                }}
              >
                {t("edit")}
              </Button>
            </div>
          )}
        </>
      )}
      {last && !history && (
        <div className="text-sm">
          <CitationTitle item={last} />
          {attribution(last)}
        </div>
      )}
      {review.open > remaining.length && (
        <p className="text-muted-foreground text-sm">{t("unmatched")}</p>
      )}
      <div className="space-y-2 border-t pt-4">
        <Button
          variant="ghost"
          className="w-full justify-between"
          aria-expanded={history}
          onClick={() => showHistory(!history)}
        >
          {t("total", { count: format.number(review.checked + review.stella) })}
          <DisclosureChevron open={history} />
        </Button>
        <p className="text-muted-foreground text-sm">
          {t("breakdown", {
            stella: format.number(review.stella),
            person: format.number(review.checked),
            name,
          })}
        </p>
        {history &&
          checked.map((item) => (
            <div key={item.key} className="space-y-2 border-t py-3 text-sm">
              <Heading level={3} variant="label">
                <CitationTitle item={item} />
              </Heading>
              <p>
                <bdi>{item.sentence}</bdi>
              </p>
              {attribution(item)}
            </div>
          ))}
      </div>
    </div>
  );
  return (
    <div
      className={cn("flex h-full min-h-0", phone && "flex-col")}
      data-slot="skill-citation-review"
    >
      {file && focus && (
        <SkillCitationText
          content={file.content}
          offset={focus.offset}
          sentence={focus.sentence}
          phone={phone}
        />
      )}
      <aside
        aria-label={t("title")}
        className={cn(
          "bg-background flex min-h-0 flex-col gap-5 p-6",
          phone
            ? "max-h-2/3 shrink-0 border-t shadow-sm"
            : "w-2/5 max-w-md min-w-80 border-s",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <Heading level={2} variant="section">
            {title}
          </Heading>
          {remaining.length > 1 && (
            <Button
              className="ms-auto"
              size="sm"
              variant="ghost"
              disabled={decide.isPending}
              disabledReason={labels("common.saving")}
              onClick={() => setPosition((current + 1) % remaining.length)}
            >
              {labels("common.next")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={labels("common.close")}
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
        <ScrollArea axis="vertical" key={active?.key} className="h-auto">
          {side}
        </ScrollArea>
      </aside>
    </div>
  );
};
