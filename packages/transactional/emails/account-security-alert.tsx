import { panic } from "better-result";

import { Body } from "../components/body";
import { Button } from "../components/button";
import { Container } from "../components/container";
import { Head } from "../components/head";
import { Heading } from "../components/heading";
import { Hr } from "../components/hr";
import { Html } from "../components/html";
import { Preview } from "../components/preview";
import { Section } from "../components/section";
import { Text } from "../components/text";
import { getEmailDirection, getTranslator } from "../i18n/translate";
import type { SupportedLang } from "../i18n/translate";
import { brand, BRAND_FOOTER_TEXT, sharedStyles } from "./_shared";
import { Wordmark } from "./_wordmark";

export type SecurityAlertEvent =
  | { type: "two-factor-enabled" }
  | { type: "two-factor-disabled" }
  | { type: "two-factor-backup-codes-regenerated" }
  | { type: "sign-in-method-unlinked" }
  | {
      type: "organization-role-elevated";
      organizationName: string;
      role: "owner" | "admin";
    };

type Props = {
  event: SecurityAlertEvent;
  time: string;
  securityUrl: string;
  lang: SupportedLang;
};

const describeEvent = (
  event: SecurityAlertEvent,
  lang: SupportedLang,
): { preview: string; heading: string; body: string } => {
  const t = getTranslator(lang);
  switch (event.type) {
    case "two-factor-enabled":
      return {
        preview: t("securityAlert.twoFactorEnabled.preview"),
        heading: t("securityAlert.twoFactorEnabled.heading"),
        body: t("securityAlert.twoFactorEnabled.body"),
      };
    case "two-factor-disabled":
      return {
        preview: t("securityAlert.twoFactorDisabled.preview"),
        heading: t("securityAlert.twoFactorDisabled.heading"),
        body: t("securityAlert.twoFactorDisabled.body"),
      };
    case "two-factor-backup-codes-regenerated":
      return {
        preview: t("securityAlert.twoFactorBackupCodesRegenerated.preview"),
        heading: t("securityAlert.twoFactorBackupCodesRegenerated.heading"),
        body: t("securityAlert.twoFactorBackupCodesRegenerated.body"),
      };
    case "sign-in-method-unlinked":
      return {
        preview: t("securityAlert.signInMethodUnlinked.preview"),
        heading: t("securityAlert.signInMethodUnlinked.heading"),
        body: t("securityAlert.signInMethodUnlinked.body"),
      };
    case "organization-role-elevated":
      return {
        preview: t("securityAlert.organizationRoleElevated.preview", {
          organizationName: event.organizationName,
          role: event.role,
        }),
        heading: t("securityAlert.organizationRoleElevated.heading"),
        body: t("securityAlert.organizationRoleElevated.body", {
          organizationName: event.organizationName,
          role: event.role,
        }),
      };
    default:
      event satisfies never;
      return panic("Unknown security alert event");
  }
};

export const Email = ({ event, time, securityUrl, lang }: Props) => {
  const t = getTranslator(lang);
  const copy = describeEvent(event, lang);

  return (
    <Html lang={lang} dir={getEmailDirection(lang)}>
      <Head />
      <Preview>{copy.preview}</Preview>
      <Body style={sharedStyles.body}>
        <Container style={sharedStyles.container}>
          <Wordmark />
          <Heading style={sharedStyles.heading}>{copy.heading}</Heading>
          <Text style={sharedStyles.text}>{copy.body}</Text>
          <Section style={styles.detailsSection}>
            <Text style={styles.detailRow}>
              <strong>{t("newDeviceLogin.time")}:</strong> {time}
            </Text>
          </Section>
          <Text style={sharedStyles.text}>{t("securityAlert.guidance")}</Text>
          <Section style={styles.buttonSection}>
            <Button href={securityUrl} style={styles.button}>
              {t("securityAlert.action")}
            </Button>
          </Section>
          <Text style={styles.actionNote}>{t("securityAlert.actionNote")}</Text>
          <Hr style={sharedStyles.hr} />
          <Text style={sharedStyles.brandFooter}>{BRAND_FOOTER_TEXT}</Text>
        </Container>
      </Body>
    </Html>
  );
};

const styles = {
  detailsSection: {
    marginBottom: "16px",
    borderRadius: "10px",
    backgroundColor: brand.backgroundCodeBlock,
    padding: "16px",
  },
  detailRow: {
    margin: "0",
    color: brand.textPrimary,
    fontSize: "14px",
    lineHeight: "22px",
  },
  buttonSection: {
    margin: "24px 0",
    textAlign: "center" as const,
  },
  button: {
    borderRadius: "8px",
    backgroundColor: brand.foreground,
    padding: "12px 24px",
    fontSize: "14px",
    fontWeight: "600",
    color: brand.foregroundOnAccent,
    textDecoration: "none",
  },
  actionNote: {
    margin: "0 0 16px",
    color: brand.textMuted,
    fontSize: "12px",
    lineHeight: "18px",
  },
} satisfies Record<string, React.CSSProperties>;
