import { Result } from "better-result";

import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";

import checkpoint from "@/api/handlers/entities/checkpoint-session";
import { isHttpStatusResponse } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { isRecord } from "@/api/lib/type-guards";
import { prepareEditSession } from "@/api/tests/helpers/desktop-edit-session";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

const draft = async (text: string) =>
  new Uint8Array(Result.unwrap(await markdownToStellaDocx(text)));

testRefusesStaleWrite(
  checkpoint,
  "different drafts cannot consume the same checkpoint token",
  async (verify) => {
    const fixture = await prepareEditSession({ base: await draft("Original") });
    try {
      const opened = await fixture.open({
        as: fixture.f.userId,
        onExpiry: "finalize",
      });
      let token = opened.sessionToken;
      await verify({
        conflict: "desktop_edit_session_taken_over",
        read: fixture.read,
        // Each save has a file of its own, so the edit's record counts them.
        countWrites: async () =>
          (await fixture.read()).audits.filter(
            ({ action, resourceType, changes }) =>
              action === AUDIT_ACTION.UPDATE &&
              resourceType === AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION &&
              isRecord(changes) &&
              "checkpointSha256Hex" in changes,
          ).length,
        open: async () => token,
        write: async (value, reading) => {
          const result = await fixture.send(
            opened,
            await draft(value),
            reading,
          );
          if (!isHttpStatusResponse(result)) {
            token = result.rotatedSessionToken;
          }
          return result;
        },
      });
    } finally {
      await fixture.dispose();
    }
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
