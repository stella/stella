/**
 * One made-up credential of every shape run output is masked for. Each is
 * joined here from its parts, so no whole one is written in the repository.
 */

const BODY = "q7RfT2mZx9KcV4bNwE8sLhY3uJ6gPaD1oX5iB0eMtHnQrS7vCk";

const base64url = (value: string) => Buffer.from(value).toString("base64url");

const keyHeader = (label: string) => `-----BEGIN ${label}-----`;

/** The line a private key starts with, as code that looks for one names it. */
export const PRIVATE_KEY_HEADER = keyHeader(["PRIVATE", "KEY"].join(" "));

const pem = (label: string) =>
  [
    keyHeader(label),
    BODY.repeat(2).slice(0, 64),
    BODY.repeat(2).slice(7, 71),
    `${BODY.slice(0, 22)}==`,
    `-----END ${label}-----`,
  ].join("\n");

export const CREDENTIALS = {
  jwt: [
    base64url('{"alg":"HS256","typ":"JWT"}'),
    base64url('{"sub":"4821","scope":"files"}'),
    BODY.slice(0, 43),
  ].join("."),
  anthropic: ["sk", "ant", "api03", `${BODY.slice(0, 40)}_-AA`].join("-"),
  openai: ["sk", "proj", BODY].join("-"),
  openaiLegacy: ["sk", BODY.slice(0, 48)].join("-"),
  google: ["AI", "za", BODY.slice(0, 35)].join(""),
  googleOAuth: [
    "ya29",
    `a0${BODY.slice(0, 24)}_${BODY.slice(4, 16)}-${BODY.slice(8, 20)}.${BODY.slice(12, 24)}`,
  ].join("."),
  huggingFace: ["hf", BODY.slice(0, 34)].join("_"),
  github: ["ghp", BODY.slice(0, 36)].join("_"),
  githubFineGrained: ["github", "pat", BODY].join("_"),
  gitlab: ["glpat", BODY.slice(0, 20)].join("-"),
  npm: ["npm", BODY.slice(0, 36)].join("_"),
  slack: ["xoxb", "284719305512", BODY.slice(0, 24)].join("-"),
  aws: ["AK", "IA", BODY.toUpperCase().slice(0, 16)].join(""),
  stripe: ["sk", "live", BODY.slice(0, 24)].join("_"),
  privateKey: pem(["RSA", "PRIVATE", "KEY"].join(" ")),
} as const;

/** A secret access key as AWS makes one: only the name beside it marks it. */
export const AWS_SECRET_KEY = `${BODY.slice(0, 13)}/${BODY.slice(13, 30)}+${BODY.slice(30, 38)}`;

/** An opaque token no issuer's prefix names: only its header marks it. */
export const OPAQUE_TOKEN = BODY.slice(3, 40);
