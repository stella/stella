import * as v from "valibot";

import { contactDetailsSchema } from "./contact-details";
import { resourceIdSchema } from "./resource-id";

export const readContact = {
  method: "GET",
  path: "/v1/contacts/:contactId",
  params: v.object({
    contactId: resourceIdSchema("contact", { description: "Contact ID" }),
  }),
  response: { 200: contactDetailsSchema },
} as const;
