const TRANSACTIONAL_EMAIL_SENDER_NAME = "stella";

const readSenderAddress = (fromAddress: string): string => {
  const trimmedAddress = fromAddress.trim();
  const addressStart = trimmedAddress.lastIndexOf("<");
  return addressStart !== -1 && trimmedAddress.endsWith(">")
    ? trimmedAddress.slice(addressStart + 1, -1).trim()
    : trimmedAddress;
};

export const formatTransactionalEmailFrom = (fromAddress: string): string =>
  `${TRANSACTIONAL_EMAIL_SENDER_NAME} <${readSenderAddress(fromAddress)}>`;

/**
 * Refuses only what cannot be a sender. An odd value the mail transport still
 * reads an address from stays "usable".
 */
export const checkTransactionalEmailFrom = (
  fromAddress: string | undefined,
): "missing" | "malformed" | "usable" => {
  if (!fromAddress?.trim()) {
    return "missing";
  }
  const address = readSenderAddress(fromAddress);
  // An "@" inside a quoted local part or a comment starts no second address.
  const parts = address.replaceAll(/"[^"]*"|\([^()]*\)/gu, "_").split("@");
  return parts.length === 2 &&
    parts.every((part) => part.trim() !== "") &&
    !/\p{Cc}/u.test(address)
    ? "usable"
    : "malformed";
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
