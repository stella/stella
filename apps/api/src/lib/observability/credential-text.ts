import * as v from "valibot";

// Three dot-separated base64url segments, each long enough to be a real token
// (>= 10 chars), so version strings ("1.2.3") and IPv4 literals never match.
const JWT_REGEX =
  /\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;

// Long hex blob (>= 32 chars): API keys, hashes, un-hyphenated ids.
const HEX_SECRET_REGEX = /\b[0-9a-fA-F]{32,}\b/gu;

// Long base64url blob (>= 40 chars): opaque access tokens, secrets. The
// base64url alphabet (no `+` or `/`) is used on purpose: including `/` would
// let this pass swallow whole URL path segments, and modern tokens (GitHub
// PATs, JWT parts, most API keys) are base64url anyway. A hex secret is caught
// by HEX_SECRET_REGEX above.
const BASE64_SECRET_REGEX = /\b[A-Za-z0-9_-]{40,}={0,2}/gu;

const REDACTED_SECRET = "[redacted-secret]";

/**
 * Where a token may start: past anything that is no word character, and past
 * the word characters that end an escape (`\\n` in JSON text, a terminal
 * colour such as `[32m`), which would otherwise hide the token behind them.
 */
const TOKEN_START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt])|(?<=\[[0-9;]{0,16}m))`;

/**
 * Credentials recognized by a prefix their issuer fixed, with the length and
 * alphabet of a real one, so an ordinary word that shares the prefix
 * (`sk-SK`, `hf_hub_download`) is never one. `prefixes` spells out how a token
 * starts, for a text that ends before the token does.
 */
const ISSUED_TOKENS = [
  {
    prefixes: ["sk-"],
    pattern: String.raw`sk-(?:(?:admin|ant|lf|or|proj|svcacct)-[A-Za-z0-9_-]{16,}|(?:[a-z0-9]{1,12}-)?[A-Za-z0-9]{20,}[A-Za-z0-9_-]*|[A-Za-z0-9_-]{2,40}(?:\*{3,}|\u2026)[A-Za-z0-9_-]{2,})`,
  },
  { prefixes: ["AIza"], pattern: "AIza[A-Za-z0-9_-]{30,}" },
  {
    prefixes: ["ya29."],
    pattern: String.raw`ya29\.[A-Za-z0-9._-]{19,}[A-Za-z0-9_-]`,
  },
  { prefixes: ["hf_"], pattern: "hf_[A-Za-z0-9]{30,}" },
  { prefixes: ["stl_syn_"], pattern: "stl_syn_[A-Za-z0-9_-]{43,}" },
  {
    prefixes: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"],
    pattern: "gh[pousr]_[A-Za-z0-9]{36,}",
  },
  { prefixes: ["github_pat_"], pattern: "github_pat_[A-Za-z0-9_]{40,}" },
  { prefixes: ["glpat-"], pattern: "glpat-[A-Za-z0-9_-]{20,}" },
  { prefixes: ["npm_"], pattern: "npm_[A-Za-z0-9]{36,}" },
  {
    prefixes: ["xoxa-", "xoxb-", "xoxe-", "xoxp-", "xoxr-", "xoxs-"],
    pattern: "xox[abeprs]-[A-Za-z0-9-]{20,}",
  },
  {
    prefixes: ["AKIA", "ASIA"],
    pattern: "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])",
  },
  {
    prefixes: ["sk_live_", "sk_test_", "rk_live_", "rk_test_"],
    pattern: "[rs]k_(?:live|test)_[A-Za-z0-9]{20,}",
  },
  {
    // A JWT's first segment is a JSON object, so it starts as `{"`, `{ ` or
    // `{` and a line break do in base64url; three dotted names never do.
    prefixes: [
      "eyA",
      "eyB",
      "eyC",
      "eyD",
      "eyI",
      "eyJ",
      "eyK",
      "eyL",
      "ew0",
      "ew1",
      "ew2",
      "ew3",
      "ewo",
      "ewp",
      "ewq",
      "ewr",
    ],
    pattern: String.raw`(?:ey[A-DI-L]|ew[0-3o-r])[A-Za-z0-9_-]{7,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
  },
] as const satisfies readonly {
  prefixes: readonly string[];
  pattern: string;
}[];

const ISSUED_TOKEN_REGEX = new RegExp(
  `${TOKEN_START}(?:${ISSUED_TOKENS.map(({ pattern }) => pattern).join("|")})`,
  "gu",
);

const PRIVATE_KEY_HEADER =
  "-----BEGIN (?:[A-Z0-9]{1,12} ){0,3}PRIVATE KEY(?: BLOCK)?-----";
/** A key's body: base64 lines, plain, escaped in JSON or marked by a diff. */
const PRIVATE_KEY_BODY = String.raw`(?:(?!-----)(?:[A-Za-z0-9+\/=\s:,.-]|\\[nrt]))*`;
const PRIVATE_KEY_REGEX = new RegExp(
  `(${PRIVATE_KEY_HEADER})(${PRIVATE_KEY_BODY})(?:-----END [A-Z0-9 ]{1,60}-----)?`,
  "gu",
);
/** Text that only names the header holds no such line. */
const PRIVATE_KEY_LINE = /[A-Za-z0-9+/=]{40}/u;

const TOKEN_CHARACTERS = "[A-Za-z0-9_~+/.=-]";
/** The full stop after a token belongs to its sentence. */
const TOKEN_END = "[A-Za-z0-9_~+/=-]";
const AUTHORIZATION_REGEX = new RegExp(
  String.raw`(${TOKEN_START}authorization\\?["']?\s{0,8}[:=]\s{0,8}\\?["']?(?:basic|bearer|token)\s{1,8})(${TOKEN_CHARACTERS}{7,}${TOKEN_END})`,
  "giu",
);
const BEARER_TOKEN_REGEX = new RegExp(
  String.raw`(${TOKEN_START}bearer\s{1,8})(${TOKEN_CHARACTERS}{15,}${TOKEN_END})`,
  "giu",
);
/** The mixture no word of a sentence has: a digit, or a capital inside. */
const OPAQUE_VALUE = /\d|[a-z][A-Z]/u;
/** Longer than any word a sentence puts after "bearer". */
const LONGER_THAN_WORDS = 32;

/**
 * Userinfo as a URL may spell it: a name and password, or one long token. The
 * characters a URL cannot hold there, and those that separate values, end it,
 * so an e-mail address later on the line (`"https://a.cz","b@c.cz"`) is not
 * read as the rest of one. A port followed by a separator is no password, and
 * neither is a shell variable that stands for one.
 */
const URL_USERINFO_REGEX =
  /(:\/\/)(?:[^\s/?#@"'`<>\\[\]{}|^(),;:]*:(?!\d{1,5}[,;)']|\$[A-Za-z_])[^\s/?#@"`<>\\[\]{}|^]+|[^\s/?#@"'`<>\\[\]{}|^(),;:]{16,})@/gu;

/**
 * AWS gives its secret access key no prefix, so only the name beside it marks
 * it: in a file, a shell, JSON or XML. The name may continue another one
 * (`PROD_AWS_SECRET_ACCESS_KEY`).
 */
const SECRET_KEY_NAME_START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=\[[0-9;]{0,16}m))`;
const SECRET_KEY_NAME = "(?:aws[_ -]?)?secret[_ -]?access[_ -]?key";
const SECRET_KEY_SEPARATOR = String.raw`\\?["']?(?:\s{0,8}(?:[:=]>?|>)\s{0,8}|\s{1,8})\\?["']?`;
const SECRET_KEY_CHARACTERS = "[A-Za-z0-9/+]";
const SECRET_KEY_REGEX = new RegExp(
  `(${SECRET_KEY_NAME_START}${SECRET_KEY_NAME}${SECRET_KEY_SEPARATOR})(${SECRET_KEY_CHARACTERS}{40})(?![A-Za-z0-9/+=])`,
  "giu",
);
/** A commit or another hash in hex has letters of one case only. */
const isSecretKeyValue = (value: string) =>
  /[a-z]/u.test(value) && /[A-Z]/u.test(value);

type Redact = (kept: string) => string;
const markRedacted: Redact = (kept) => `${kept}${REDACTED_SECRET}`;

const redactSecretKeys = (input: string, redact: Redact): string =>
  input.replace(SECRET_KEY_REGEX, (match, name: string, value: string) =>
    isSecretKeyValue(value) ? redact(name) : match,
  );

/** The credentials recognized in any text, whatever it is about. */
const redactCertainCredentials = (input: string, redact: Redact): string =>
  redactSecretKeys(input, redact)
    .replace(PRIVATE_KEY_REGEX, (match, _header: string, body: string) =>
      PRIVATE_KEY_LINE.test(body) ? redact("") : match,
    )
    .replace(ISSUED_TOKEN_REGEX, () => redact(""))
    .replace(AUTHORIZATION_REGEX, (match, scheme: string, value: string) =>
      OPAQUE_VALUE.test(value) ? redact(scheme) : match,
    )
    .replace(BEARER_TOKEN_REGEX, (match, scheme: string, value: string) =>
      /\d/u.test(value) || value.length >= LONGER_THAN_WORDS
        ? redact(scheme)
        : match,
    )
    .replace(
      URL_USERINFO_REGEX,
      (_match, separator: string) => `${redact(separator)}@`,
    );

/**
 * `input` without the credentials it holds, for text that is not about one:
 * what a command printed, a diff, an answer. Only a credential's own shape is
 * removed, so code, file names, hashes, ids and prose stay as they are.
 * Redacting redacted text changes nothing.
 */
export const sanitizeOutputCredentials = (input: string): string =>
  redactCertainCredentials(input, markRedacted);

/**
 * `value` without the credentials it holds, where `name` is the field that
 * holds it: some are marked only by that name. The pair is read as JSON spells
 * it, so a field and the text it was streamed as lose the same credentials.
 */
export const sanitizeFieldCredentials = (
  name: string,
  value: string,
): string => {
  const field = `${JSON.stringify(name)}:`;
  const pair = `${field}${JSON.stringify(value)}`;
  const masked = redactSecretKeys(pair, markRedacted);
  if (masked === pair) {
    return sanitizeOutputCredentials(value);
  }
  // The name may hold a key too, so it is measured as it was masked.
  const maskedField = redactSecretKeys(field, markRedacted);
  return sanitizeOutputCredentials(
    v.parse(v.string(), JSON.parse(masked.slice(maskedField.length))),
  );
};

/** The longest unfinished credential a text's end is searched for. */
const OPEN_CREDENTIAL_MAX_CHARS = 16 * 1024;

const properPrefixes = (text: string) =>
  Array.from({ length: text.length - 1 }, (_, index) =>
    text.slice(0, index + 1),
  );

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Every way the name of a secret access key may have begun. */
const SECRET_KEY_NAME_PREFIXES = [
  ...new Set(
    ["", "_", " ", "-"].flatMap((afterAws) =>
      ["", "_", " ", "-"].flatMap((afterSecret) =>
        ["", "_", " ", "-"].flatMap((afterAccess) => {
          const name = `secret${afterSecret}access${afterAccess}key`;
          return [name, `aws${afterAws}${name}`].flatMap(properPrefixes);
        }),
      ),
    ),
  ),
];

const ISSUED_PREFIXES = ISSUED_TOKENS.flatMap(({ prefixes }) => [...prefixes]);
/** What a credential may have come to where a text ends inside it. */
const OPEN_CREDENTIAL_REGEXES = [
  new RegExp(
    `${TOKEN_START}(?:${ISSUED_PREFIXES.map(escapeRegExp).join("|")})[A-Za-z0-9_.*\\u2026-]*$`,
    "u",
  ),
  new RegExp(
    `${TOKEN_START}(?:${[...new Set(ISSUED_PREFIXES.flatMap(properPrefixes))].map(escapeRegExp).join("|")})$`,
    "u",
  ),
  new RegExp(
    String.raw`${TOKEN_START}authorization\\?["']?\s{0,8}(?:[:=]\s{0,8}\\?["']?(?:[a-z]{0,6}|(?:basic|bearer|token)\s{1,8}${TOKEN_CHARACTERS}*))?$`,
    "iu",
  ),
  new RegExp(
    String.raw`${TOKEN_START}bearer(?:\s{1,8}${TOKEN_CHARACTERS}*)?$`,
    "iu",
  ),
  new RegExp(
    `${TOKEN_START}(?:${["authorization", "bearer"].flatMap(properPrefixes).join("|")})$`,
    "iu",
  ),
  new RegExp(
    `${SECRET_KEY_NAME_START}${SECRET_KEY_NAME}(?:\\\\?["']?|${SECRET_KEY_SEPARATOR}${SECRET_KEY_CHARACTERS}{0,40}|\\\\?["']?\\s{0,8}[:=]?>?)$`,
    "iu",
  ),
  new RegExp(
    `${SECRET_KEY_NAME_START}(?:${SECRET_KEY_NAME_PREFIXES.join("|")})$`,
    "iu",
  ),
  // An escape or a color code, after which a name may start.
  /\\[nrt]?$/u,
  /\[[0-9;]{0,16}$/u,
  /:\/{0,2}$/u,
  /:\/\/[^\s/?#@"`<>\\[\]{}|^]+$/u,
  /-{1,5}$/u,
  /-----[A-Z][A-Z0-9 ]{0,60}-{0,5}$/u,
  new RegExp(
    `${PRIVATE_KEY_HEADER}${PRIVATE_KEY_BODY}(?:-----[A-Z0-9 ]{0,60}-{0,5})?$`,
    "u",
  ),
];

/**
 * Where a credential the text ends in may start, or the text's length when it
 * ends in none: everything before is settled, whatever text follows. A
 * credential that ends the text counts too, since more of it may follow.
 */
export const openCredentialStart = (text: string): number => {
  const from = Math.max(0, text.length - OPEN_CREDENTIAL_MAX_CHARS);
  const end = text.slice(from);
  let start = text.length;
  for (const pattern of OPEN_CREDENTIAL_REGEXES) {
    const match = pattern.exec(end);
    if (match !== null) {
      start = Math.min(start, from + match.index);
    }
  }
  return start;
};

// Provider keys, including the masked forms providers echo back in errors
// ("sk-proj-****abcd", "sk-ab…wxyz"): the visible fragment is still a key.
const PREFIXED_SECRET_REGEX =
  /\b(?:sk-[A-Za-z0-9_*.\u2026-]*[A-Za-z0-9_*\u2026]|AIza[A-Za-z0-9_-]+|hf_[A-Za-z0-9]+|stl_syn_[A-Za-z0-9_-]{43})/gu;
// Userinfo in a URL ("https://user:token@host/…").
const URL_CREDENTIALS_REGEX = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
const BEARER_SECRET_REGEX =
  /(\bBearer\s+)[A-Za-z0-9_~+/-]+(?:\.[A-Za-z0-9_~+/-]+)*=*/giu;

/**
 * Secret-only projection of a provider's diagnostic; the text around a secret
 * stays whole. The text is known to be about a key, so anything that may be
 * one is removed, however short.
 */
export const sanitizeCredentialText = (
  input: string,
  secrets: readonly string[] = [],
) => {
  let text = input;
  let redactions = 0;
  for (const secret of secrets) {
    if (secret === "") {
      continue;
    }
    const parts = text.split(secret);
    redactions += parts.length - 1;
    text = parts.join(REDACTED_SECRET);
  }
  const redact = () => {
    redactions += 1;
    return REDACTED_SECRET;
  };
  for (const pattern of [JWT_REGEX, PREFIXED_SECRET_REGEX]) {
    text = text.replace(pattern, redact);
  }
  text = text.replace(BEARER_SECRET_REGEX, (_match, scheme: string) => {
    redactions += 1;
    return `${scheme}${REDACTED_SECRET}`;
  });
  text = text.replace(URL_CREDENTIALS_REGEX, (_match, scheme: string) => {
    redactions += 1;
    return `${scheme}${REDACTED_SECRET}@`;
  });
  // Last: the passes above read a longer run of characters as one secret.
  text = redactCertainCredentials(text, (kept) => {
    redactions += 1;
    return `${kept}${REDACTED_SECRET}`;
  });
  return { text, redactions };
};

export const sanitizeFeedbackSecrets = (input: string) => {
  const credentialPass = sanitizeCredentialText(input);
  let { text, redactions } = credentialPass;
  const redact = () => {
    redactions += 1;
    return REDACTED_SECRET;
  };
  for (const pattern of [HEX_SECRET_REGEX, BASE64_SECRET_REGEX]) {
    text = text.replace(pattern, redact);
  }
  return { text, redactions };
};
