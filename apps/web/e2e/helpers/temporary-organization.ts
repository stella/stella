import type { APIRequestContext } from "@playwright/test";
import { request as playwrightRequest } from "@playwright/test";
import { panic, Result } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { organizationCreateOutputSchema } from "@stll/api-contract/organization-create";

import { E2E_API_ORIGIN } from "./api";
import { deleteTestOrganization, readOrganizations } from "./organization";
import { signInWithEmailOtp } from "./sign-in";
import { expect } from "./test";

type ObjectValue = Record<string, unknown>;
const isObjectValue = (value: unknown): value is ObjectValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const objectValue = (value: unknown): ObjectValue => {
  if (!isObjectValue(value)) {
    throw new Error("Expected an object response from the auth API");
  }
  return value;
};

export const stringField = (object: ObjectValue, key: string): string => {
  const value = object[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected ${key} in the auth API response`);
  }
  return value;
};

export const deleteTemporaryUser = async (
  api: APIRequestContext,
  email: string,
) => {
  const sendOtp = await api.post(`${E2E_API_ORIGIN}/v1/me/delete/send-otp`);
  expect(
    sendOtp.ok(),
    `Deleting ${email}: ${String(sendOtp.status())} ${await sendOtp.text()}`,
  ).toBe(true);

  const otpResponse = await api.get(
    `${E2E_API_ORIGIN}/dev-public/last-otp?email=${encodeURIComponent(email)}`,
  );
  expect(otpResponse.ok(), await otpResponse.text()).toBe(true);
  const otp = stringField(objectValue(await otpResponse.json()), "otp");

  const deleted = await api.post(`${E2E_API_ORIGIN}/v1/me/delete/verify`, {
    data: { code: otp },
  });
  expect(deleted.ok(), await deleted.text()).toBe(true);
};

const invitationSchema = v.object({ id: v.string() });

type CreateTemporaryOrganizationOptions = { label: string; webUrl: string };

type InvitedRole = "admin" | "intern" | "member";

export type TemporaryOrganization = {
  /** The owner's session, with the organization active. */
  api: APIRequestContext;
  email: string;
  organizationId: string;
  organizationName: string;
  /** A new user who accepted an invitation, with the organization active. */
  addMember: (label: string, role?: InvitedRole) => Promise<APIRequestContext>;
  /** Deletes the account of somebody `addMember` returned, before the cleanup. */
  deleteAccount: (member: APIRequestContext) => Promise<void>;
  /** Deletes the organization with everything in it, then its users. */
  cleanup: () => Promise<void>;
  /** Removes what a failed setup left behind, then throws its error. */
  rollBack: (setupError: unknown) => Promise<never>;
};

/** An organization with a new owner, for one test alone. */
export const createTemporaryOrganization = async ({
  label,
  webUrl,
}: CreateTemporaryOrganizationOptions): Promise<TemporaryOrganization> => {
  const token = randomUUID().slice(0, 8);
  const slug = `${label}-${token}`.toLowerCase();
  const users: { api: APIRequestContext; email: string }[] = [];
  const contexts: APIRequestContext[] = [];

  const signUp = async (userLabel: string) => {
    const api = await playwrightRequest.newContext({
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: { origin: new URL(webUrl).origin },
    });
    contexts.push(api);
    const email = `${userLabel}-${token}@stella.dev`;
    await signInWithEmailOtp(api, email);
    users.push({ api, email });
    return { api, email };
  };
  const activate = async (api: APIRequestContext, organizationId: string) => {
    const activated = await api.post(
      `${E2E_API_ORIGIN}/api/auth/organization/set-active`,
      { data: { organizationId } },
    );
    expect(activated.ok(), await activated.text()).toBe(true);
  };
  const deleteUsers = async () => {
    for (const user of users) {
      await deleteTemporaryUser(user.api, user.email);
    }
  };
  const dispose = async () => {
    await Promise.all(contexts.map(async (api) => await api.dispose()));
  };

  let organizationId: string | undefined;
  // Deletes without the audit export, which needs a worker the failed setup
  // may not have had. Each step runs whatever the one before it answered.
  const rollBack = async (setupError: unknown): Promise<never> => {
    const failures: string[] = [];
    const attempt = async (step: () => Promise<void>) => {
      const done = await Result.tryPromise(step);
      if (Result.isError(done)) {
        failures.push(String(done.error.cause));
      }
    };
    const owner = users.at(0);
    if (owner !== undefined && organizationId !== undefined) {
      await attempt(async () => {
        const deleted = await owner.api.post(
          `${E2E_API_ORIGIN}/api/auth/organization/delete`,
          { data: { organizationId } },
        );
        expect(deleted.ok(), await deleted.text()).toBe(true);
      });
    }
    for (const { api, email } of users) {
      await attempt(async () => await deleteTemporaryUser(api, email));
    }
    await attempt(dispose);
    if (failures.length === 0) {
      throw setupError;
    }
    throw new Error(
      `${String(setupError)}\nIts rollback left data behind: ${failures.join("; ")}`,
      { cause: setupError },
    );
  };
  try {
    const { api, email } = await signUp(label);
    const organizationName = `Profile test ${token}`;
    const organization = await api.post(`${E2E_API_ORIGIN}/v1/organizations`, {
      data: { name: organizationName, slug },
      headers: {
        "Idempotency-Key": slug,
        [CAPABILITY_REQUEST_HEADER]: "organizations.create",
      },
    });
    expect(organization.ok(), await organization.text()).toBe(true);
    const created = v.parse(
      organizationCreateOutputSchema,
      await organization.json(),
    ).organizationId;
    organizationId = created;
    await activate(api, created);

    return {
      api,
      email,
      organizationId: created,
      organizationName,
      addMember: async (memberLabel, role = "member") => {
        const member = await signUp(memberLabel);
        const invited = await api.post(
          `${E2E_API_ORIGIN}/api/auth/organization/invite-member`,
          { data: { email: member.email, role } },
        );
        expect(invited.ok(), await invited.text()).toBe(true);
        const { id } = v.parse(invitationSchema, await invited.json());
        const accepted = await member.api.post(
          `${E2E_API_ORIGIN}/api/auth/organization/accept-invitation`,
          { data: { invitationId: id } },
        );
        expect(accepted.ok(), await accepted.text()).toBe(true);
        await activate(member.api, created);
        return member.api;
      },
      deleteAccount: async (member) => {
        const index = users.findIndex((user) => user.api === member);
        const user = users.at(index);
        // The first user owns the organization and goes only with it.
        if (index < 1 || user === undefined) {
          panic("Only an added member's account can be deleted here");
        }
        await deleteTemporaryUser(user.api, user.email);
        users.splice(index, 1);
      },
      cleanup: async () => {
        try {
          // First, since its only owner cannot be deleted while it exists. A
          // test may have deleted it as its own step.
          const remaining = await readOrganizations(api);
          if (remaining.some(({ id }) => id === created)) {
            await deleteTestOrganization(api, created);
          }
          await deleteUsers();
        } catch (error) {
          // Said apart from the test: a refused cleanup, such as a rate limit,
          // is no finding about the product.
          throw new Error(
            `Cleanup of the temporary organization "${slug}" failed after the test; its own steps are reported separately`,
            { cause: error },
          );
        } finally {
          await dispose();
        }
      },
      rollBack,
    };
  } catch (error) {
    return await rollBack(error);
  }
};
