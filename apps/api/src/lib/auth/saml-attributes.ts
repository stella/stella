/**
 * The attribute names a SAML profile field is read from, in order: the names
 * stella's setup guides ask for, then the claim URIs Entra ID and AD FS send
 * when an admin keeps the defaults.
 */
const SAML_NAME_ATTRIBUTES = {
  givenName: [
    "givenName",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  ],
  surname: [
    "surname",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
  ],
  displayName: [
    "displayName",
    "http://schemas.microsoft.com/identity/claims/displayname",
  ],
} as const;

type SamlAttributes = Readonly<Record<string, string | readonly string[]>>;

const firstValue = (
  attributes: SamlAttributes,
  names: readonly string[],
): string | undefined => {
  for (const name of names) {
    const raw = attributes[name];
    const value = (typeof raw === "string" ? raw : raw?.[0])?.trim();
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
};

/**
 * The person's name a verified assertion states: given name and surname, or
 * the display name; undefined when it states neither.
 */
export const samlAssertedName = (
  attributes: SamlAttributes,
): string | undefined => {
  const fullName = [
    firstValue(attributes, SAML_NAME_ATTRIBUTES.givenName),
    firstValue(attributes, SAML_NAME_ATTRIBUTES.surname),
  ]
    .filter((part) => part !== undefined)
    .join(" ");
  return fullName === ""
    ? firstValue(attributes, SAML_NAME_ATTRIBUTES.displayName)
    : fullName;
};
