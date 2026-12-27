import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Heading } from "@stll/ui/heading";
import { EllipsisIcon, ExternalLinkIcon } from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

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
  isPublicStatuteCountry,
} from "@/lib/statutes/statute-route";

type Review = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof skillCitationReviewOptions>["queryFn"]>
    >
  >["review"]
>;
type Item = Review["items"][number];

const CitationTitle = ({ item }: { item: Item }) => {
  const { citation, source } = item;
  if (!source || !isPublicStatuteCountry(source.country.toLowerCase())) {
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
      <ExternalLinkIcon className="text-muted-foreground inline size-3.5" />
    </Link>
  );
};

export const CitationReviewButton = ({
  skillId,
  review,
  name,
  summary,
  onEdit,
}: {
  onEdit: (path: string) => void;
  skillId: string;
  review: Review;
  name: string;
  summary: string;
}) => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const t = useTranslations("knowledge.agentSkills.citationReview");
  const labels = useTranslations();
  const [open, setOpen] = useState(false);
  const cache = useQueryClient();
  const options = skillCitationReviewOptions(activeOrganizationId, id, skillId);
  const format = useFormatter();
  const decide = useMutation({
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
    onError: (error) => notifyUserError(error, t("failed")),
    onSettled: async () =>
      await cache.invalidateQueries({ queryKey: options.queryKey }),
  });
  const sorted = review.items.toSorted(
    (a, b) => Number(a.checkedAt !== null) - Number(b.checkedAt !== null),
  );
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {t("title")}
      </Button>
      <DialogPopup size="lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{summary}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="divide-y">
            {sorted.map((item) => (
              <div
                key={item.key}
                className="flex flex-col gap-2 py-4 sm:flex-row sm:items-center sm:gap-5"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <Heading level={3} variant="label">
                    <CitationTitle item={item} />
                  </Heading>
                  <p className="text-sm">
                    <bdi>{item.sentence}</bdi>
                  </p>
                  {item.checkedAt && (
                    <p className="text-muted-foreground text-sm">
                      {t("by", {
                        name,
                        date: format.dateTime(new Date(item.checkedAt), {
                          dateStyle: "long",
                        }),
                      })}
                    </p>
                  )}
                </div>
                {review.canCheck && (
                  <div className="flex shrink-0 items-center justify-end gap-1">
                    <Button
                      size="sm"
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
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={labels("common.edit")}
                          />
                        }
                      >
                        <EllipsisIcon className="size-4" />
                      </MenuTrigger>
                      <MenuPopup>
                        <MenuItem
                          onClick={() => {
                            setOpen(false);
                            onEdit(item.path);
                          }}
                        >
                          {t("edit")}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </div>
                )}
              </div>
            ))}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {labels("common.close")}
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
