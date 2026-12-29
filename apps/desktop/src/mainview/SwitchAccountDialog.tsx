import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { useTranslations } from "use-intl";

import { Avatar, AvatarFallback } from "@stll/ui/avatar";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Heading } from "@stll/ui/heading";
import { ArrowDownIcon, UserRoundIcon } from "@stll/ui/icons";
import { getInitials } from "@stll/ui/initials";
import { MiddleTruncate } from "@stll/ui/middle-truncate";

import {
  DesktopIntlProvider,
  isSupportedLanguage,
  loadMessages,
} from "../i18n";

const RETENTION_DAYS = [7, 30, 90] as const;

type Profile = { email: string; name: string; organization: string };

const AccountRow = ({
  profile,
  next = false,
}: {
  profile: Profile;
  next?: boolean;
}) => (
  <div className="flex items-center gap-3">
    <Avatar aria-hidden="true" className="size-11 text-sm">
      <AvatarFallback
        className={
          next
            ? "bg-foreground text-background"
            : "bg-muted text-muted-foreground"
        }
      >
        {profile.name && profile.name !== profile.email ? (
          getInitials(profile.name)
        ) : (
          <UserRoundIcon className="size-5" />
        )}
      </AvatarFallback>
    </Avatar>
    <div className="flex min-w-0 flex-1 flex-col items-start">
      <div
        dir="ltr"
        className={
          next
            ? "text-foreground flex max-w-full text-lg leading-6 font-semibold"
            : "text-muted-foreground flex max-w-full text-lg leading-6"
        }
      >
        <MiddleTruncate value={profile.email} />
      </div>
      {profile.organization && (
        <div
          dir="auto"
          className="text-muted-foreground text-sm leading-5 wrap-anywhere"
        >
          {profile.organization}
        </div>
      )}
    </div>
  </div>
);

const TranscriptNotice = ({
  current,
  days,
}: {
  current: Profile;
  days: number;
}) => {
  const t = useTranslations("dialog");
  const history = useTranslations("transcribe.history");
  return (
    <div className="text-muted-foreground mt-5 flex min-w-0 items-baseline text-sm leading-5 whitespace-pre">
      {t.rich("switchPrivacy", {
        account: current.name || current.email,
        owner: () => <MiddleTruncate value={current.name || current.email} />,
        detail: (word) => (
          <DottedDetail
            title={history("title")}
            detail={t("switchRetention", { days })}
          >
            {word}
          </DottedDetail>
        ),
      })}
    </div>
  );
};

type Respond = (approved: boolean) => void;

const SwitchAccountDialog = ({
  current,
  next,
  days,
  respond,
}: {
  current: Profile;
  next: Profile;
  days: number;
  respond: Respond;
}) => {
  const t = useTranslations("dialog");
  return (
    <div className="mx-auto max-w-[528px]">
      <Heading level={1} variant="section">
        {t("switchTitle")}
      </Heading>
      <div className="mt-7">
        <AccountRow profile={current} />
        <div className="text-muted-foreground flex h-9 w-11 items-center justify-center">
          <DirectionalIcon
            icon={ArrowDownIcon}
            flip={false}
            className="size-4"
          />
        </div>
        <AccountRow profile={next} next />
      </div>
      {days > 0 && (
        // Keep both answers in place while the detail is open.
        <div className="max-[620px]:pb-24">
          <TranscriptNotice current={current} days={days} />
        </div>
      )}
      <footer className="mt-10 flex items-center justify-end gap-2">
        <Button
          autoFocus
          variant="outline"
          type="button"
          onClick={() => respond(false)}
        >
          {t("cancel")}
        </Button>
        <Button type="button" onClick={() => respond(true)}>
          {t("switchConfirm")}
        </Button>
      </footer>
    </div>
  );
};

export const showSwitchAccount = async (
  dialog: HTMLElement,
  params: URLSearchParams,
  respond: Respond,
) => {
  const lang = document.documentElement.lang;
  const language = isSupportedLanguage(lang) ? lang : "en";
  const messages = await loadMessages(language);
  const read = (key: string) => params.get(key)?.trim() ?? "";
  const current = {
    email: read("currentEmail"),
    name: read("currentName"),
    organization: read("currentOrganization"),
  };
  const next = {
    email: read("accountEmail"),
    name: read("accountName"),
    organization: read("organizationName"),
  };
  if (!current.email || !next.email || !next.organization) {
    respond(false);
    return;
  }
  // The static window measures its content immediately after mounting.
  const root = createRoot(dialog);
  flushSync(() =>
    root.render(
      <DesktopIntlProvider language={language} messages={messages}>
        <SwitchAccountDialog
          current={current}
          next={next}
          days={
            RETENTION_DAYS.find((days) => String(days) === read("days")) ?? 0
          }
          respond={respond}
        />
      </DesktopIntlProvider>,
    ),
  );
};
