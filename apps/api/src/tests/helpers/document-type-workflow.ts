import * as v from "valibot";

import { documentTypes } from "@/api/db/schema";
import listTypes from "@/api/handlers/document-types/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;

/** The document types both organizations classify by, as each one lists them. */
export const typeLists = ({ people, request, eventsAbout, testDb }: Actors) => {
  const add = async (
    by: "owner" | "stranger",
    label: string,
    sortOrder: number,
    key = label.toLowerCase(),
  ) => {
    const type = {
      id: createSafeId<"documentType">(),
      key,
      label,
      sortOrder,
    };
    await testDb
      .insert(documentTypes)
      .values({ ...type, organizationId: people[by].organizationId });
    return type;
  };
  const list = async (by: "lawyer" | "stranger") => {
    const { items } = await shownBy(
      listTypes,
      v.object({
        items: v.array(
          v.object({
            id: v.string(),
            key: v.string(),
            label: v.string(),
            sortOrder: v.number(),
          }),
        ),
      }),
      request(listTypes, { by, method: "GET", route: "/v1/document-types" }),
    );
    return items;
  };
  const read = async () => ({
    own: await list("lawyer"),
    elsewhere: await list("stranger"),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE),
  });
  return { add, read };
};
