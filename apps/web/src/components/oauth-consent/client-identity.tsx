import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";
import { PlugIcon, ShieldCheckIcon, TriangleAlertIcon } from "@stll/ui/icons";

import { isStellaClient } from "@/components/oauth-consent/client-identity.logic";
import type { ConsentClientIdentity } from "@/components/oauth-consent/client-identity.logic";
import { ConsentClientOriginShell } from "@/components/oauth-consent/consent-step.pending";
import {
  classifyOAuthDestination,
  oauthReturnAddresses,
} from "@/components/oauth-consent/oauth-destination.logic";
import { VerifiedClientMark } from "@/components/oauth-consent/verified-client-mark";
import { useFormatter } from "@/i18n/formatting-context";
import type { OAuthConsentInfo } from "@/lib/oauth-provider";

/** The client's mark: its verified logo, else a neutral connection mark. */
export const ConsentClientMark = ({
  identity,
}: {
  identity: ConsentClientIdentity;
}) =>
  identity.type === "verified" ? (
    <VerifiedClientMark brand={identity.brand} className="size-6" />
  ) : (
    <PlugIcon className="size-6" data-slot="unverified-client-mark" />
  );

/** The title of the step: who asks, with its own mark when stella knows it. */
export const ConsentClientTitle = ({
  identity,
}: {
  identity: ConsentClientIdentity;
}) => {
  const t = useTranslations("consent");
  const title = t(isStellaClient(identity) ? "signInTitle" : "connectTitle", {
    clientName: identity.name,
  });
  if (identity.type !== "verified") {
    return <span className="wrap-anywhere">{title}</span>;
  }
  return (
    <span className="flex items-center gap-3">
      <VerifiedClientMark brand={identity.brand} className="size-7 shrink-0" />
      <span className="min-w-0">{title}</span>
    </span>
  );
};

/** Who vouches for the app, or that nobody does. */
const ClientVouch = ({ identity }: { identity: ConsentClientIdentity }) => {
  const t = useTranslations("consent");
  switch (identity.type) {
    case "verified":
      return <p>{t("verifiedPublisher", { publisher: identity.publisher })}</p>;
    case "unverified":
      return (
        <p className="font-medium">
          <DottedDetail
            title={t("unverifiedNamed")}
            detail={t("unverifiedExplanation")}
          >
            <span className="text-foreground">{t("unverifiedNamed")}</span>
          </DottedDetail>
        </p>
      );
    case "unknown":
    case "verified_unbranded":
      // The location is known, but it does not identify the publisher, so
      // nothing is claimed about who made the app.
      return null;
    default:
      identity satisfies never;
      return panic("Unhandled consent client identity");
  }
};

const CLIENT_ORIGIN_ICONS = {
  verified: <ShieldCheckIcon />,
  verified_unbranded: <PlugIcon />,
  unknown: <PlugIcon />,
  unverified: <TriangleAlertIcon className="text-warning" />,
} as const satisfies Record<ConsentClientIdentity["type"], ReactNode>;

/** What stella knows about the app: who vouches for it and where it returns. */
export const ConsentClientOrigin = ({
  identity,
  info,
  redirectUri,
}: {
  identity: ConsentClientIdentity;
  info: OAuthConsentInfo;
  redirectUri: string | null;
}) => {
  const t = useTranslations("consent");
  const format = useFormatter();
  const destination = classifyOAuthDestination(info, redirectUri);
  // The server holds a verified app to its registered addresses, so the app's
  // name says where it returns. Anyone else's app shows the address itself.
  const returnsToKnownApp =
    destination === "app" && identity.type === "verified";
  const addresses = oauthReturnAddresses(info, redirectUri);
  return (
    <ConsentClientOriginShell icon={CLIENT_ORIGIN_ICONS[identity.type]}>
      <ClientVouch identity={identity} />
      {destination === "loopback" && (
        <p className="text-muted-foreground wrap-anywhere">
          {t("returnsLocally", { clientName: identity.name })}
        </p>
      )}
      {returnsToKnownApp && (
        <p className="text-muted-foreground wrap-anywhere">
          {t("returnsToClient", { clientName: identity.name })}
        </p>
      )}
      {destination !== "loopback" &&
        !returnsToKnownApp &&
        addresses.length > 0 && (
          <p className="text-muted-foreground wrap-anywhere">
            {t.rich("returnsToAddress", {
              address: format.list(addresses),
              host: (chunks) => <bdi>{chunks}</bdi>,
            })}
          </p>
        )}
      {info.clientIdHost !== null && identity.type !== "verified" && (
        <p className="text-muted-foreground wrap-anywhere">
          {t.rich("publishedBy", {
            host: (chunks) => <bdi>{chunks}</bdi>,
            publisherHost: info.clientIdHost,
          })}
        </p>
      )}
    </ConsentClientOriginShell>
  );
};
