import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";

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
import type { NotificationDetails } from "../push/notification-details";
import { pushAlertBody } from "../push/push-alert";
import { NotificationDetailsBlock } from "./_notification-details";
import { brand, BRAND_FOOTER_TEXT, sharedStyles } from "./_shared";
import { Wordmark } from "./_wordmark";

/**
 * Report exports send their own status email, with the export's link; every
 * other kind is emailed with this template.
 */
export type NotificationEmailKind = Exclude<
  NotificationKind,
  | typeof NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED
  | typeof NOTIFICATION_KIND.REPORT_EXPORT_FAILED
>;

/** What to do next, one line per kind, under the kind's headline. */
const NOTIFICATION_EMAIL_LINE_KEYS = {
  [NOTIFICATION_KIND.MENTION]: "notificationEmail.line.mention",
  [NOTIFICATION_KIND.COMMENT]: "notificationEmail.line.mention",
  [NOTIFICATION_KIND.CHAT_COMMENT]: "notificationEmail.line.mention",
  [NOTIFICATION_KIND.CHAT_SHARED]: "notificationEmail.line.chatShared",
  [NOTIFICATION_KIND.TASK_ASSIGNED]: "notificationEmail.line.taskAssigned",
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: "notificationEmail.line.inboxItem",
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: "notificationEmail.line.inboxItem",
  [NOTIFICATION_KIND.REQUEST_DECLINED]: "notificationEmail.line.inboxItem",
  [NOTIFICATION_KIND.REQUEST_REOPENED]: "notificationEmail.line.inboxItem",
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]:
    "notificationEmail.line.flowRunAwaitingApproval",
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]:
    "notificationEmail.line.flowRunCompleted",
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: "notificationEmail.line.flowRunFailed",
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]:
    "notificationEmail.line.localRunLimitReset",
  [NOTIFICATION_KIND.ANNOUNCEMENT]: "notificationEmail.line.announcement",
} as const satisfies Record<
  NotificationEmailKind,
  `notificationEmail.line.${string}`
>;

/** Whether a notification of `kind` is emailed with this template. */
export const isNotificationEmailKind = (
  kind: NotificationKind,
): kind is NotificationEmailKind =>
  Object.hasOwn(NOTIFICATION_EMAIL_LINE_KEYS, kind);

export type NotificationEmailProps = {
  kind: NotificationEmailKind;
  lang: SupportedLang;
  /** Where the notification points in stella; the person signs in to see it. */
  appUrl: string;
  /** Turns these emails off for this kind, without signing in. */
  unsubscribeUrl: string;
  /**
   * What it is about, as plain text; null when the organization keeps
   * details out of emails, which then name nothing.
   */
  details: NotificationDetails;
};

/**
 * One notification, by email. Its headline is the kind's fixed sentence (the
 * same one a phone shows), followed by what it is about unless the
 * organization keeps details out of emails.
 */
export const Email = ({
  appUrl,
  details,
  kind,
  lang,
  unsubscribeUrl,
}: NotificationEmailProps) => {
  const t = getTranslator(lang);
  const headline = pushAlertBody(lang, kind);

  return (
    <Html lang={lang} dir={getEmailDirection(lang)}>
      <Head />
      <Preview>{headline}</Preview>
      <Body style={sharedStyles.body}>
        <Container style={sharedStyles.container}>
          <Wordmark />
          <Heading style={sharedStyles.heading}>{headline}</Heading>
          <Text style={sharedStyles.text}>
            {t(NOTIFICATION_EMAIL_LINE_KEYS[kind])}
          </Text>
          <NotificationDetailsBlock details={details} lang={lang} />
          <Section style={styles.buttonSection}>
            <Button href={appUrl} style={styles.button}>
              {t("notificationEmail.action")}
            </Button>
          </Section>
          <Hr style={sharedStyles.hr} />
          <Text style={sharedStyles.footer}>
            {details === null
              ? t("notificationEmail.privacy")
              : t("notificationEmail.detailsNotice")}
          </Text>
          <Text style={sharedStyles.footer}>
            {t("notificationEmail.reason")}{" "}
            <a href={unsubscribeUrl} style={styles.unsubscribe}>
              {t("notificationEmail.unsubscribe")}
            </a>
          </Text>
          <Text style={sharedStyles.brandFooter}>{BRAND_FOOTER_TEXT}</Text>
        </Container>
      </Body>
    </Html>
  );
};

const styles = {
  buttonSection: {
    margin: "24px 0",
    textAlign: "center",
  },
  button: {
    backgroundColor: brand.blue,
    borderRadius: "8px",
    color: brand.foregroundOnAccent,
    fontSize: "16px",
    fontWeight: "600",
    padding: "12px 24px",
    textDecoration: "none",
  },
  unsubscribe: {
    color: brand.textMuted,
    textDecoration: "underline",
  },
} satisfies Record<string, React.CSSProperties>;
