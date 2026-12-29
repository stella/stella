import { panic } from "better-result";
import { createInterface } from "node:readline";

import { requireLocalDevOpen } from "@/api/runtime-mode";
import {
  authnRequestOf,
  createSamlIdentityProvider,
} from "@/api/tests/helpers/saml-identity-provider";

// Playwright and the Postgres tests use the same local directory. Only its
// certificate and its replies cross the pipe, never the temporary key.
requireLocalDevOpen("Company sign-in journey");
const [issuer, email, acsUrl] = process.argv.slice(2);
if (!issuer || !email || !acsUrl) {
  panic("Expected the journey's issuer, address and reply URL");
}
const provider = await createSamlIdentityProvider({ issuer });
const user = {
  objectId: Bun.randomUUIDv7(),
  userPrincipalName: email,
  mail: email,
  givenName: "Ada",
  surname: "Lovelace",
  displayName: "Ada Lovelace",
};
process.stdout.write(
  `${provider.certificatePem.replace(/-----[^-]+-----|\s/gu, "")}\n`,
);
for await (const line of createInterface({ input: process.stdin })) {
  const request = authnRequestOf(new URL(line));
  const reply = provider.respond(
    {
      user,
      attributes: { email, givenName: user.givenName, surname: user.surname },
    },
    { request, audience: request.issuer, acsUrl },
  );
  process.stdout.write(`${reply}\n`);
}
