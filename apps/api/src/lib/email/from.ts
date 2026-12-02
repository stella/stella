const TRANSACTIONAL_EMAIL_SENDER_NAME = "stella";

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
