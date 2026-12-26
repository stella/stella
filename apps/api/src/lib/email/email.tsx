import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { FeedbackReportInput } from "@stll/api-contract/feedback";
import * as AccountSecurityAlert from "@stll/transactional/emails/account-security-alert";
import type { SecurityAlertEvent } from "@stll/transactional/emails/account-security-alert";
import { subject as accountSecurityAlertSubject } from "@stll/transactional/emails/account-security-alert-subject";
import * as BetterAuthOTP from "@stll/transactional/emails/better-auth-otp";
import { subject as betterAuthOTPSubject } from "@stll/transactional/emails/better-auth-otp-subject";
import * as InvoiceLink from "@stll/transactional/emails/invoice-link";
import type { InvoiceLinkEmailProps } from "@stll/transactional/emails/invoice-link";
import { subject as invoiceLinkSubject } from "@stll/transactional/emails/invoice-link-subject";
import * as NewDeviceLogin from "@stll/transactional/emails/new-device-login";
import { subject as newDeviceLoginSubject } from "@stll/transactional/emails/new-device-login-subject";
import * as NotificationEmail from "@stll/transactional/emails/notification";
import type { NotificationEmailProps } from "@stll/transactional/emails/notification";
import { subject as notificationEmailSubject } from "@stll/transactional/emails/notification-subject";
import * as OrganizationInvitation from "@stll/transactional/emails/organization-invitation";
import { subject as organizationInvitationSubject } from "@stll/transactional/emails/organization-invitation-subject";
import * as ProductFeedback from "@stll/transactional/emails/product-feedback";
import { subject as productFeedbackSubject } from "@stll/transactional/emails/product-feedback-subject";
import * as ReportExportStatus from "@stll/transactional/emails/report-export-status";
import type { ReportExportEmailStatus } from "@stll/transactional/emails/report-export-status";
import { subject as reportExportStatusSubject } from "@stll/transactional/emails/report-export-status-subject";
import {
  LOCATION_MAP_CONTENT_TYPE,
  type MapPlace,
  renderLocationMap,
} from "@stll/transactional/map/location-map";
import type { NotificationDetails } from "@stll/transactional/push/notification-details";
import { renderEmail } from "@stll/transactional/render";

import { env } from "@/api/env";
import type { ViewerLocation } from "@/api/lib/auth/viewer-location";
import {
  emailAddressSchema,
  normalizeEmail,
} from "@/api/lib/email/normalized-email";
import {
  readRecipientRefusal,
  recordRecipientFailures,
} from "@/api/lib/email/recipient-deliverability";
import { requireCommittedWrites } from "@/api/lib/idempotency/committed-side-effect";
import type { SupportedLang } from "@/api/lib/locale";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isSyntheticPrincipal } from "@/api/lib/synthetic-principal/constants";
import { isLocalDevOpen } from "@/api/runtime-mode";

import { isEmailTransportConfigComplete } from "./config";
import { formatTransactionalEmailFrom, resolveSecurityEmailFrom } from "./from";
import { createSESTransport, SES_REQUEST_TIMEOUT_MS } from "./ses";
import { createSMTPTransport, SMTP_SEND_MAX_MS } from "./smtp";
import { EMAIL_DELIVERY } from "./transport";
import type { EmailTransport, InlineImage } from "./transport";

export const isTransactionalEmailConfigured = () =>
  isEmailTransportConfigComplete({
    emailProvider: env.EMAIL_PROVIDER,
    sesAccessKeyId: env.SES_ACCESS_KEY_ID,
    sesRegion: env.SES_REGION,
    sesSecretAccessKey: env.SES_SECRET_ACCESS_KEY,
    smtpHost: env.SMTP_HOST,
    smtpPassword: env.SMTP_PASSWORD,
    smtpPort: env.SMTP_PORT,
    smtpUsername: env.SMTP_USERNAME,
    transactionalEmailFrom: env.TRANSACTIONAL_EMAIL_FROM,
  });

const resolveTransport = (): EmailTransport => {
  switch (env.EMAIL_PROVIDER) {
    case "ses":
      return createSESTransport({
        region:
          env.SES_REGION ??
          panic("SES_REGION required when EMAIL_PROVIDER=ses"),
        ...(env.SES_ACCESS_KEY_ID && {
          accessKeyId: env.SES_ACCESS_KEY_ID,
        }),
        ...(env.SES_SECRET_ACCESS_KEY && {
          secretAccessKey: env.SES_SECRET_ACCESS_KEY,
        }),
        ...(env.SES_CONFIGURATION_SET && {
          configurationSetName: env.SES_CONFIGURATION_SET,
        }),
      });
    case "smtp":
      return createSMTPTransport({
        host:
          env.SMTP_HOST ?? panic("SMTP_HOST required when EMAIL_PROVIDER=smtp"),
        port:
          env.SMTP_PORT ?? panic("SMTP_PORT required when EMAIL_PROVIDER=smtp"),
        ...(env.SMTP_USERNAME && {
          username: env.SMTP_USERNAME,
        }),
        ...(env.SMTP_PASSWORD && {
          password: env.SMTP_PASSWORD,
        }),
        requireTLS: !isLocalDevOpen(),
      });
    case undefined:
      return panic(
        "EMAIL_PROVIDER is required before sending transactional email",
      );
    default: {
      env.EMAIL_PROVIDER satisfies never;
      return panic(`Unhandled email_provider: ${String(env.EMAIL_PROVIDER)}`);
    }
  }
};

// A failed lookup sends anyway; it is observed, never fatal to the send.
const deliverabilityUnread = failureSink({
  event: "email.send.deliverability_unread",
  expected: [],
});

// A dropped send whose failure is not recorded is observed, never fatal.
const skippedSendUnrecorded = failureSink({
  event: "email.send.skip_unrecorded",
  expected: [],
});

/**
 * Whether the provider has refused this recipient's account address, so a
 * send would only be dropped. A failed read sends anyway: the provider still
 * refuses what it must, and a sign-in code must not wait on this lookup.
 */
const isRefusedRecipient = async (to: string): Promise<boolean> => {
  const address = v.safeParse(emailAddressSchema, to);
  if (!address.success) {
    return false;
  }
  const refusal = await Result.tryPromise(
    async () => await readRecipientRefusal(normalizeEmail(address.output)),
  );
  if (refusal.isErr()) {
    observeFailure(refusal.error, { sink: deliverabilityUnread });
    return false;
  }
  if (refusal.value === undefined) {
    return false;
  }
  logger.info("email.send.skipped_undeliverable", {
    "user.id": refusal.value.userId,
    "delivery.refusal_reason": refusal.value.reason,
  });
  // A dropped send is recorded like a provider suppression-list bounce,
  // account or not.
  const recorded = await Result.tryPromise(
    async () =>
      await recordRecipientFailures(
        [{ email: normalizeEmail(address.output), reason: "suppressed" }],
        new Date(),
      ),
  );
  if (recorded.isErr()) {
    observeFailure(recorded.error, { sink: skippedSendUnrecorded });
  }
  return true;
};

/** After this long no transport is still delivering a message. */
export const EMAIL_DELIVERY_MAX_MS = Math.max(
  SES_REQUEST_TIMEOUT_MS,
  SMTP_SEND_MAX_MS,
);

let cachedTransport: EmailTransport | undefined;
let deliveryTransport: EmailTransport | undefined;

const getTransport = (): EmailTransport => {
  cachedTransport ??= {
    send: async (message) => {
      requireCommittedWrites("email.send");
      if (isSyntheticPrincipal({ email: message.to })) {
        return { type: "skipped" };
      }
      if (await isRefusedRecipient(message.to)) {
        return { type: "skipped" };
      }
      deliveryTransport ??= resolveTransport();
      return await deliveryTransport.send(message);
    },
  };
  return cachedTransport;
};

const getTransactionalEmailFrom = () =>
  formatTransactionalEmailFrom(
    env.TRANSACTIONAL_EMAIL_FROM ??
      panic("TRANSACTIONAL_EMAIL_FROM is required before sending email"),
  );

const getSecurityEmailFrom = () =>
  resolveSecurityEmailFrom({
    securityEmailFrom: env.SECURITY_EMAIL_FROM,
    transactionalEmailFrom:
      env.TRANSACTIONAL_EMAIL_FROM ??
      panic("TRANSACTIONAL_EMAIL_FROM is required before sending email"),
  });

type SendOTPEmailProps = {
  email: string;
  otp: string;
  type: BetterAuthOTP.OtpEmailType;
  lang: SupportedLang;
};

export const sendOTPEmail = async ({
  email,
  otp,
  type,
  lang,
}: SendOTPEmailProps) => {
  const node = <BetterAuthOTP.Email lang={lang} otp={otp} type={type} />;
  const { html, text } = renderEmail(node);

  return await getTransport().send({
    from: getSecurityEmailFrom(),
    to: email,
    subject: betterAuthOTPSubject(lang),
    html,
    text,
  });
};

type SendAccountSecurityAlertEmailProps = {
  email: string;
  event: SecurityAlertEvent;
  time: string;
  securityUrl: string;
  lang: SupportedLang;
};

export const sendAccountSecurityAlertEmail = async ({
  email,
  event,
  time,
  securityUrl,
  lang,
}: SendAccountSecurityAlertEmailProps) => {
  const node = (
    <AccountSecurityAlert.Email
      event={event}
      lang={lang}
      securityUrl={securityUrl}
      time={time}
    />
  );
  const { html, text } = renderEmail(node);

  return await getTransport().send({
    from: getSecurityEmailFrom(),
    to: email,
    subject: accountSecurityAlertSubject(event, lang),
    html,
    text,
  });
};

type SendNewDeviceLoginEmailProps = {
  email: string;
  device: NewDeviceLogin.SignInDevice;
  ipAddress: NewDeviceLogin.SignInAddress;
  location: ViewerLocation;
  time: string;
  sessionsUrl: string;
  lang: SupportedLang;
};

export const sendNewDeviceLoginEmail = async ({
  email,
  device,
  ipAddress,
  location,
  time,
  sessionsUrl,
  lang,
}: SendNewDeviceLoginEmailProps) => {
  const map =
    location.type === "known" && location.coordinates !== null
      ? await renderSignInLocationMap({
          point: location.coordinates,
          countryCode: location.countryCode,
        })
      : null;
  const node = (
    <NewDeviceLogin.Email
      device={device}
      ipAddress={ipAddress}
      lang={lang}
      location={
        location.type === "known"
          ? {
              type: "known",
              city: location.city,
              region: location.region,
              countryCode: location.countryCode,
              map: map === null ? null : { contentId: map.contentId },
            }
          : { type: "unknown" }
      }
      sessionsUrl={sessionsUrl}
      time={time}
    />
  );
  const { html, text } = renderEmail(node);

  return await getTransport().send({
    from: getSecurityEmailFrom(),
    to: email,
    subject: newDeviceLoginSubject(lang),
    html,
    text,
    ...(map === null ? {} : { inlineImages: [map] }),
  });
};

const SIGN_IN_LOCATION_MAP_CONTENT_ID = "sign-in-location-map";

// The notice still goes out without the map; a map that fails to render is
// observed, never fatal to the send.
const locationMapUnrendered = failureSink({
  event: "email.new_device_login.location_map_unrendered",
  expected: [],
});

// A country code the map cannot find is a defect in its country table; the
// map is still sent, with no country shaded.
const locationMapCountryUnresolved = failureSink({
  event: "email.new_device_login.location_map_country_unresolved",
  expected: [],
});

class LocationMapCountryUnresolvedError extends TaggedError(
  "LocationMapCountryUnresolvedError",
)<{ message: string; countryCode: string }> {}

const renderSignInLocationMap = async (
  place: MapPlace,
): Promise<InlineImage | null> => {
  const rendered = await Result.tryPromise(
    async () => await renderLocationMap(place),
  );
  if (rendered.isErr()) {
    observeFailure(rendered.error, { sink: locationMapUnrendered });
    return null;
  }
  const { png, highlight } = rendered.value;
  if (highlight.type === "unresolved") {
    observeFailure(
      new LocationMapCountryUnresolvedError({
        message: "The location map has no feature for the reported country",
        countryCode: highlight.countryCode,
      }),
      { sink: locationMapCountryUnresolved },
    );
  }
  return {
    contentId: SIGN_IN_LOCATION_MAP_CONTENT_ID,
    filename: "sign-in-location.png",
    contentType: LOCATION_MAP_CONTENT_TYPE,
    content: png,
  };
};

type SendOrganizationInvitationProps = {
  email: string;
  inviteLink: string;
  invitedByUsername: string;
  organizationName: string;
  lang: SupportedLang;
};

export const sendOrganizationInvitation = async ({
  email,
  inviteLink,
  invitedByUsername,
  organizationName,
  lang,
}: SendOrganizationInvitationProps) => {
  const node = (
    <OrganizationInvitation.Email
      invitedByUsername={invitedByUsername}
      inviteLink={inviteLink}
      lang={lang}
      organizationName={organizationName}
    />
  );
  const { html, text } = renderEmail(node);

  await getTransport().send({
    from: getTransactionalEmailFrom(),
    to: email,
    subject: organizationInvitationSubject(lang, {
      organizationName,
    }),
    html,
    text,
  });
};

type SendFeedbackEmailOptions = {
  to: string;
  receipt: string;
  report: FeedbackReportInput;
  reporter: ProductFeedback.FeedbackReporter;
  serverVersion: string;
};

export const sendFeedbackEmail = async ({
  receipt,
  report,
  reporter,
  serverVersion,
  to,
}: SendFeedbackEmailOptions) => {
  const node = (
    <ProductFeedback.Email
      receipt={receipt}
      report={report}
      reporter={reporter}
      serverVersion={serverVersion}
    />
  );
  const { html, text } = renderEmail(node);

  await getTransport().send({
    from: getTransactionalEmailFrom(),
    to,
    subject: productFeedbackSubject({
      kind: report.kind,
      receipt,
      title: report.title,
    }),
    html,
    text,
  });
};

type RenderReportExportStatusEmailOptions = {
  appUrl: string;
  lang: SupportedLang;
  status: ReportExportEmailStatus;
  details: NotificationDetails;
};

export const renderReportExportStatusEmail = ({
  appUrl,
  details,
  lang,
  status,
}: RenderReportExportStatusEmailOptions) => {
  const node = (
    <ReportExportStatus.Email
      appUrl={appUrl}
      details={details}
      lang={lang}
      status={status}
    />
  );
  const { html, text } = renderEmail(node);
  return {
    html,
    subject: reportExportStatusSubject(lang, status),
    text,
  };
};

type SendReportExportStatusEmailOptions =
  RenderReportExportStatusEmailOptions & {
    email: string;
  };

export const sendReportExportStatusEmail = async ({
  appUrl,
  details,
  email,
  lang,
  status,
}: SendReportExportStatusEmailOptions) => {
  const rendered = renderReportExportStatusEmail({
    appUrl,
    details,
    lang,
    status,
  });
  await getTransport().send({
    from: getTransactionalEmailFrom(),
    to: email,
    ...rendered,
  });
};

type SendInvoiceLinkEmailOptions = InvoiceLinkEmailProps & {
  to: string;
  /** The firm's address: the platform sends, the firm receives the replies. */
  replyTo: string;
};

/** One invoice link to one recipient; nothing is attached. */
export const sendInvoiceLinkEmail = async ({
  to,
  replyTo,
  ...props
}: SendInvoiceLinkEmailOptions) => {
  const { html, text } = renderEmail(<InvoiceLink.Email {...props} />);
  await getTransport().send({
    from: getTransactionalEmailFrom(),
    to,
    replyTo,
    subject: invoiceLinkSubject(props.lang, {
      documentType: props.documentType,
      invoiceNumber: props.invoiceNumber,
      firmName: props.firmName,
    }),
    html,
    text,
  });
};

/** A notification email, rendered: what {@link sendNotificationEmail} sends. */
const renderNotificationEmail = (props: NotificationEmailProps) => {
  const { html, text } = renderEmail(<NotificationEmail.Email {...props} />);
  return {
    html,
    subject: notificationEmailSubject(props.lang, props.kind),
    text,
  };
};

type SendNotificationEmailOptions = NotificationEmailProps & {
  to: string;
  /** The API address one click on a mail client's unsubscribe button posts to. */
  oneClickUnsubscribeUrl: string;
};

/** One notification by email, at most once, with one-click unsubscribe headers. */
export const sendNotificationEmail = async ({
  to,
  oneClickUnsubscribeUrl,
  ...props
}: SendNotificationEmailOptions) =>
  await getTransport().send({
    from: getTransactionalEmailFrom(),
    to,
    ...renderNotificationEmail(props),
    listUnsubscribeUrl: oneClickUnsubscribeUrl,
    delivery: EMAIL_DELIVERY.AT_MOST_ONCE,
  });
