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

export type TaskAssignedEmailProps = {
  /** The colleague who assigned the task, as their account names them. */
  actorName: string;
  lang: SupportedLang;
  /** The matter the task sits in; the person signs in to read it. */
  appUrl: string;
  /** Turns these emails off for this person without signing in. */
  unsubscribeUrl: string;
};

/**
 * "A colleague assigned you a task." It names who assigned it and nothing
 * about the task itself: the details stay behind sign-in.
 */
export const Email = ({
  actorName,
  appUrl,
  lang,
  unsubscribeUrl,
}: TaskAssignedEmailProps) => {
  const t = getTranslator(lang);
  const subjectLine = t("taskAssignedEmail.subject", { actorName });

  return (
    <Html lang={lang} dir={getEmailDirection(lang)}>
      <Head />
      <Preview>{subjectLine}</Preview>
      <Body style={sharedStyles.body}>
        <Container style={sharedStyles.container}>
          <Wordmark />
          <Heading style={sharedStyles.heading}>
            {t("pushAlert.taskAssigned")}
          </Heading>
          <Text style={sharedStyles.text}>
            {t("taskAssignedEmail.body", { actorName })}
          </Text>
          <Section style={styles.buttonSection}>
            <Button href={appUrl} style={styles.button}>
              {t("reportExportStatus.action")}
            </Button>
          </Section>
          <Hr style={sharedStyles.hr} />
          <Text style={sharedStyles.footer}>
            {t("taskAssignedEmail.privacy")}
          </Text>
          <Text style={sharedStyles.footer}>
            {t("taskAssignedEmail.reason")}{" "}
            <a href={unsubscribeUrl} style={styles.unsubscribe}>
              {t("taskAssignedEmail.unsubscribe")}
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
