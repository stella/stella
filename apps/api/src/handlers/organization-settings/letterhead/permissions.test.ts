import { expect, test } from "bun:test";

import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import content from "./content/get";
import remove from "./delete";
import status from "./get";
import upload from "./update";

test.each([status, content])(
  "organization stationery is limited to internal members",
  async (endpoint) => {
    const result = await endpoint.handler(
      createTestHandlerContext({
        safeDb: NO_DB,
        scopedDb: NO_DB,
        audit: NO_AUDIT,
        memberRole: sessionMemberRole("external"),
      }),
    );
    expect(result).toMatchObject({ code: 403 });
  },
);

test.each([upload, remove])(
  "a regular member cannot change the organization letterhead",
  async (endpoint) => {
    const result = await endpoint.handler(
      createTestHandlerContext({
        safeDb: NO_DB,
        scopedDb: NO_DB,
        audit: NO_AUDIT,
        memberRole: sessionMemberRole("member"),
      }),
    );
    expect(result).toMatchObject({
      code: 403,
      response: { code: "forbidden" },
    });
  },
);
