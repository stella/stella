import * as v from "valibot";

import { jsonObjectAnswer } from "./browser-response";
import { liveBrowserRoutes } from "./browser-routes";
import {
  contactDetailsSchema,
  contactDetailsWireSchema,
} from "./contact-details";
import { resourceIdSchema } from "./resource-id";

export const readContact = {
  ...liveBrowserRoutes.readContact,
  params: v.object({
    contactId: resourceIdSchema("contact", { description: "Contact ID" }),
  }),
  wire: { 200: jsonObjectAnswer(contactDetailsWireSchema) },
  response: { 200: contactDetailsSchema },
} as const;
