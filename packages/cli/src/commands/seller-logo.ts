import { buildCommand } from "@stricli/core";
import type { Command } from "@stricli/core";
import { Result } from "better-result";

import { scopeGranted } from "../auth/command-scopes.js";
import type { Context } from "../context.js";
import { inferFileMimeType } from "../file-mime-type.js";
import { formatCapabilityCommand } from "../generate-capability-tree.js";
import { EXIT_CODES } from "../mcp-constants.js";
import { buildCommonFlags, type CommonFlagValues } from "../output-flags.js";
import { buildRenderPlan, renderResult, terminalWidth } from "../output.js";
import {
  readOutputFormat,
  reservedFlagUsageError,
  setExit,
  writersFor,
} from "../run-leaf-command.js";
import {
  createSetSellerLogoDependencies,
  SELLER_LOGO_CAPABILITIES,
  setSellerLogo,
} from "../set-seller-logo.js";
import { renderNestedFailure } from "./upload.js";

const COMMAND = "seller-profile set-logo";
const REQUIRED_SCOPE = "billing_write";

type SetSellerLogoFlags = CommonFlagValues & {
  readonly file: string;
  readonly sellerProfileId: string;
};

const parseString = (input: string): string => input;

export const setSellerLogoCommand: Command<Context> = buildCommand<
  SetSellerLogoFlags,
  [],
  Context
>({
  docs: {
    brief: "Set an issuer profile's invoice logo from a local image",
    fullDescription:
      "Reads a local SVG, PNG or JPEG, opens a presigned logo upload, PUTs the exact bytes with the signed headers, and stores the upload as the issuer profile's logo, replacing any. The server scans the image and stores it as a PNG at print resolution. Remove a logo with 'stella capability seller-profiles logo-delete'.",
  },
  func: async function func(this: Context, flags) {
    const writers = writersFor(this);
    const usageError = reservedFlagUsageError(flags);
    if (usageError !== null) {
      writers.stderr(`${usageError}\n`);
      setExit(this, EXIT_CODES.validation);
      return;
    }
    if (this.serverUrl === undefined || this.token === undefined) {
      writers.stderr(
        "Not signed in. Run 'stella auth login' to authenticate.\n",
      );
      setExit(this, EXIT_CODES.auth);
      return;
    }
    if (
      !scopeGranted({
        effectiveGrants: this.effectiveGrants,
        scope: REQUIRED_SCOPE,
      })
    ) {
      writers.stderr(
        `Missing scope stella:${REQUIRED_SCOPE}. Re-run 'stella auth login' to grant stella:${REQUIRED_SCOPE}.\n`,
      );
      setExit(this, EXIT_CODES.auth);
      return;
    }

    const format = readOutputFormat(flags, this);
    const stored = await setSellerLogo({
      dependencies: createSetSellerLogoDependencies({
        serverUrl: this.serverUrl,
        token: this.token,
      }),
      input: { filePath: flags.file, sellerProfileId: flags.sellerProfileId },
    });
    if (Result.isOk(stored)) {
      renderResult({
        width: terminalWidth(this),
        plan: buildRenderPlan({
          payload: stored.value,
          itemsKey: undefined,
          textPath: undefined,
          singleReadActive: true,
          columns: undefined,
        }),
        format,
        writers,
        allActive: false,
      });
      return;
    }
    if (stored.error.type !== "finalize") {
      renderNestedFailure({
        command: COMMAND,
        context: this,
        failure: stored.error,
        format,
      });
      return;
    }
    renderNestedFailure({
      command: COMMAND,
      context: this,
      failure: stored.error.failure,
      format,
    });
    writers.stderr(
      `hint: retry storing it with '${formatCapabilityCommand(SELLER_LOGO_CAPABILITIES.store)} --seller-profile-id ${flags.sellerProfileId} --upload-id ${stored.error.uploadId} --mime-type ${inferFileMimeType(flags.file)}'\n`,
    );
  },
  parameters: {
    flags: {
      ...buildCommonFlags(),
      file: {
        brief: "Local SVG, PNG or JPEG file",
        kind: "parsed",
        parse: parseString,
      },
      sellerProfileId: {
        brief: "Issuer profile id",
        kind: "parsed",
        parse: parseString,
      },
    },
  },
});
