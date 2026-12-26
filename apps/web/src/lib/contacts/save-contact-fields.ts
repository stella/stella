import { hashKey } from "@tanstack/react-query";
import { Result, TaggedError } from "better-result";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import type { ContactUpdate } from "@/lib/contacts/mutations";
import type { ContactDetail } from "@/lib/contacts/queries";
import { APIError } from "@/lib/errors/api";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";

/** How often one save reads the contact again before it is refused. */
export const CONTACT_SAVE_ATTEMPTS = 3;

/** A field being saved holds something else than when the person read it. */
export class ContactFieldChangedError extends TaggedError(
  "ContactFieldChangedError",
)<{ message: string }> {}

/** Whether a save was refused for a change made since the contact was read. */
export const isContactChangedError = (
  error: unknown,
): error is ContactFieldChangedError | APIError =>
  ContactFieldChangedError.is(error) ||
  (APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE);

const readField = (holder: unknown, field: string): unknown =>
  typeof holder === "object" && holder !== null
    ? Reflect.get(holder, field)
    : undefined;

/** What the contact holds in the places these fields write to. */
const storedFields = (fields: ContactUpdate, contact: ContactDetail) =>
  hashKey([
    Object.keys(fields).map((field) =>
      field === "metadata"
        ? Object.keys(fields.metadata ?? {}).map((section) =>
            readField(contact.metadata, section),
          )
        : readField(contact, field),
    ),
    // A rate counts in its currency, so another currency is another rate.
    fields.defaultHourlyRate === undefined ? null : contact.currency,
  ]);

type SaveContactFieldsOptions<TResult> = {
  fields: ContactUpdate;
  /** The contact as the person saw it when they saved. */
  read: ContactDetail;
  /** The newest version at hand. */
  newest: ContactDetail;
  readAgain: () => Promise<ContactDetail>;
  send: (
    body: ContactUpdate & { expectedUpdatedAt: string },
  ) => Promise<TResult>;
};

/**
 * Saves fields against the version they were read at. A change to another
 * field is no reason to ask: the contact is read again and the save repeated.
 * A change to a field being saved refuses it, and nothing is written.
 */
export const saveContactFields = async <TResult>({
  fields,
  read,
  newest,
  readAgain,
  send,
}: SaveContactFieldsOptions<TResult>): Promise<TResult> => {
  const asRead = storedFields(fields, read);
  const attempt = async (
    contact: ContactDetail,
    attemptsLeft: number,
  ): Promise<TResult> => {
    if (storedFields(fields, contact) !== asRead) {
      return readQueryResult(
        Result.err(
          new ContactFieldChangedError({
            message: "The contact field changed since it was read",
          }),
        ),
      );
    }
    const saved = await queryResultWithExpectedRefusal({
      run: async () =>
        await send({ ...fields, expectedUpdatedAt: contact.updatedAt }),
      isExpectedRefusal: isContactChangedError,
    });
    if (Result.isOk(saved) || attemptsLeft <= 1) {
      return readQueryResult(saved);
    }
    return await attempt(await readAgain(), attemptsLeft - 1);
  };
  return await attempt(newest, CONTACT_SAVE_ATTEMPTS);
};
