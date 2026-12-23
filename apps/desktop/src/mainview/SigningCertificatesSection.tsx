import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useFormatter, useNow, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { SignatureIcon } from "@stll/ui/icons";
import { ListEmpty, ListItemMedia, ListItemStatus } from "@stll/ui/list";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";
import { Skeleton } from "@stll/ui/skeleton";

import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import { isExpired, isSigningCertificates } from "./signing-certificates";
import type { SigningCertificate } from "./signing-certificates";

type Listing =
  | { type: "looking" }
  | { type: "failed" }
  | { type: "ready"; certificates: readonly SigningCertificate[] };

const CertificateRow = ({
  certificate,
}: {
  certificate: SigningCertificate;
}) => {
  const { expiresOn, issuer, label, token } = certificate;
  const t = useTranslations("signingCertificates");
  const tDialog = useTranslations("dialog");
  const format = useFormatter();
  const date = format.dateTime(new Date(`${expiresOn}T00:00:00Z`), {
    dateStyle: "long",
    timeZone: "UTC",
  });
  const expired = isExpired(certificate, useNow());
  return (
    <SettingsRow
      description={
        issuer === null
          ? t("validUntil", { date })
          : t("issuedBy", { date, issuer })
      }
      media={
        <ListItemMedia>
          <SignatureIcon aria-hidden="true" />
        </ListItemMedia>
      }
      title={<bdi>{label}</bdi>}
    >
      {expired ? (
        <ListItemStatus tone="destructive">{t("expired")}</ListItemStatus>
      ) : null}
      {!expired && token !== null ? (
        <ListItemStatus tone="success">
          {tDialog("pdfSignOnToken", { tokenLabel: token.label })}
        </ListItemStatus>
      ) : null}
    </SettingsRow>
  );
};

/** What this computer can sign PDFs with, the one used last first. */
export const SigningCertificatesSection = () => {
  const t = useTranslations("signingCertificates");
  const tDialog = useTranslations("dialog");
  const [listing, setListing] = useState<Listing>({ type: "looking" });

  const read = async () => {
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("signing_certificates"),
    );
    if (
      Result.isError(result) ||
      !isSigningCertificates(result.value) ||
      result.value.state === "keychainUnavailable"
    ) {
      setListing({ type: "failed" });
      return;
    }
    setListing({ certificates: result.value.identities, type: "ready" });
  };
  useMountEffect(() => {
    void read();
  });

  const rows = () => {
    switch (listing.type) {
      case "looking":
        return (
          <SettingsRow
            description={<Skeleton className="mt-1 h-3 w-56" />}
            media={<Skeleton className="size-8 rounded-md" />}
            title={<Skeleton className="h-4 w-32" />}
          />
        );
      case "failed":
        return <ListEmpty>{t("unreadable")}</ListEmpty>;
      case "ready":
        return listing.certificates.length === 0 ? (
          <ListEmpty>
            {tDialog(
              DESKTOP_PLATFORM === "mac"
                ? "pdfSignNoIdentities"
                : "pdfSignNoIdentitiesCertificateStore",
            )}
          </ListEmpty>
        ) : (
          listing.certificates.map((certificate) => (
            <CertificateRow certificate={certificate} key={certificate.id} />
          ))
        );
      default:
        listing satisfies never;
        return panic("Unknown certificate listing state.");
    }
  };

  return (
    <SettingsSection
      action={
        <Button
          disabled={listing.type === "looking"}
          disabledReason={t("looking")}
          onClick={() => {
            setListing({ type: "looking" });
            void read();
          }}
          variant="ghost"
        >
          {t("lookAgain")}
        </Button>
      }
      title={t("title")}
    >
      {rows()}
    </SettingsSection>
  );
};
