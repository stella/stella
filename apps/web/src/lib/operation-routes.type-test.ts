import { expectTypeOf } from "bun:test";

import type { WebRoutes as Generated } from "@/generated/api-routes.gen";
import type { WebRoutes } from "@/lib/operation-routes";

type Contacts = WebRoutes["v1"]["contacts"];
type PrintedContacts = Generated["v1"]["contacts"];

expectTypeOf<Contacts[":contactId"]["get"]>().toEqualTypeOf<
  PrintedContacts[":contactId"]["get"]
>();
expectTypeOf<Contacts["export"]["get"]>().toEqualTypeOf<
  PrintedContacts["export"]["get"]
>();
expectTypeOf<
  WebRoutes["v1"]["chat"]["tool-grants"]["coverage"]["get"]
>().toEqualTypeOf<Generated["v1"]["chat"]["tool-grants"]["coverage"]["get"]>();
expectTypeOf<
  Contacts[":contactId"]["get"]["response"][200]["createdAt"]
>().toEqualTypeOf<string>();
expectTypeOf<
  Contacts["export"]["get"]["response"][200]
>().toEqualTypeOf<Response>();

type Turn = WebRoutes["v1"]["chat"]["threads"][":threadId"]["turns"][":turnId"];
type PrintedTurn =
  Generated["v1"]["chat"]["threads"][":threadId"]["turns"][":turnId"];
expectTypeOf<Turn["join"]["get"]>().toEqualTypeOf<PrintedTurn["join"]["get"]>();
expectTypeOf<Turn["resume"]["get"]>().toEqualTypeOf<
  PrintedTurn["resume"]["get"]
>();
