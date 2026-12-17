import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { InfoIcon } from "@stll/ui/icons";

import type { ChatMessageMetadata } from "@/components/chat/chat-ui-tools-types";
import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityDate } from "@/lib/statutes/statute-format";

type Notices = ChatMessageMetadata["skillLawNotices"];

const SkillLawNotice = ({
  notice,
}: {
  notice: NonNullable<Notices>[number];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const date = formatValidityDate(notice.inForce, format);
  const { review } = notice;
  return (
    <div
      className="text-muted-foreground flex items-start gap-1.5 rounded-lg border px-3 py-2 text-xs"
      role="status"
    >
      <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <p className="min-w-0 wrap-anywhere">
        {t.rich("chat.skills.provisionChanged", {
          provision: notice.provision,
          bdi: (chunks) => <UserText>{chunks}</UserText>,
        })}
        {date !== null && <> {t("lawHome.inForceFrom", { date })}</>}
        {review !== null && (
          <>
            {" "}
            <Button
              render={
                <Link
                  params={{ skillId: review.skillId }}
                  search={{ proposalId: review.proposalId }}
                  to="/knowledge/tools/skills/$skillId"
                />
              }
              size="inline"
            >
              {t("inbox.lawChange.openProposal")}
            </Button>
          </>
        )}
      </p>
    </div>
  );
};

export const SkillLawNotices = ({ notices }: { notices: Notices }) =>
  notices?.map((notice) => (
    <SkillLawNotice key={notice.signalId} notice={notice} />
  )) ?? null;
