import * as v from "valibot";

const TRANSACTIONAL_EMAIL_SENDER_NAME = "stella";
const HEADER_CONTROL_CHAR_RE = /[\r\n\0]/u;
const mailboxEmailSchema = v.pipe(v.string(), v.email());

/**
 * Extracts a single bare email address from either `user@example.com` or
 * `Display Name <user@example.com>`, returning `null` if the input contains
 * header control characters or does not hold a valid single mailbox.
 */
export const extractSenderMailboxAddress = (
  fromAddress: string,
): string | null => {
  if (HEADER_CONTROL_CHAR_RE.test(fromAddress)) {
    return null;
  }
  const trimmed = fromAddress.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let candidate = trimmed;
  if (trimmed.includes("<") || trimmed.includes(">")) {
    const start = trimmed.indexOf("<");
    const lastStart = trimmed.lastIndexOf("<");
    const end = trimmed.indexOf(">");
    if (
      start === -1 ||
      start !== lastStart ||
      end !== trimmed.length - 1 ||
      end <= start + 1
    ) {
      return null;
    }
    candidate = trimmed.slice(start + 1, end).trim();
  }
  return v.safeParse(mailboxEmailSchema, candidate).success ? candidate : null;
};

export const formatTransactionalEmailFrom = (fromAddress: string): string => {
  const trimmedAddress = fromAddress.trim();
  const addressStart = trimmedAddress.lastIndexOf("<");

  if (addressStart !== -1 && trimmedAddress.endsWith(">")) {
    const address = trimmedAddress.slice(addressStart + 1, -1).trim();
    return `${TRANSACTIONAL_EMAIL_SENDER_NAME} <${address}>`;
  }

  return `${TRANSACTIONAL_EMAIL_SENDER_NAME} <${trimmedAddress}>`;
};

type ResolveSecurityEmailFromOptions = {
  securityEmailFrom: string | undefined;
  transactionalEmailFrom: string;
};

/**
 * Resolves the `From` header for security-critical emails (OTPs, new-device
 * notices, account security alerts). Uses `SECURITY_EMAIL_FROM` when set so
 * operators can isolate security mail on a dedicated subdomain with its own
 * DKIM/SPF/DMARC `p=reject` policy; otherwise falls back to
 * `TRANSACTIONAL_EMAIL_FROM`.
 */
export const resolveSecurityEmailFrom = ({
  securityEmailFrom,
  transactionalEmailFrom,
}: ResolveSecurityEmailFromOptions): string => {
  const dedicated = securityEmailFrom?.trim();
  return formatTransactionalEmailFrom(
    dedicated && dedicated.length > 0 ? dedicated : transactionalEmailFrom,
  );
};
