import { Result } from "better-result";

import { SignedOutError } from "@/connection/errors";
import type { TokenError } from "@/connection/errors";
import type { AccessTokenSource } from "@/connection/session";

/**
 * Which image of a chat file the phone loads: the file itself, or the
 * preview the server made of it when it was stored.
 */
export const USER_FILE_IMAGE = {
  content: "content",
  thumbnail: "thumbnail",
} as const;

type UserFileImage = (typeof USER_FILE_IMAGE)[keyof typeof USER_FILE_IMAGE];

/**
 * How the phone loads a chat file's image: the API's address for it, which
 * sends the image on to storage, and the token it takes. The token rides in
 * a header, never in the address.
 */
export type UserFileImageSource = {
  readonly uri: string;
  readonly headers: { readonly Authorization: string };
};

/** The address and token the phone loads one of a chat file's images with. */
export const userFileImageSource = async ({
  fileId,
  image,
  source,
}: {
  readonly fileId: string;
  readonly image: UserFileImage;
  readonly source: AccessTokenSource;
}): Promise<Result<UserFileImageSource, SignedOutError | TokenError>> =>
  await Result.gen(async function* () {
    const token = yield* Result.await(source.accessToken());
    const session = source.session();
    if (session === undefined) {
      return Result.err(
        new SignedOutError({ message: "The session is no longer current" }),
      );
    }
    return Result.ok({
      uri: `${session.serverUrl}/v1/user-files/${encodeURIComponent(fileId)}/${image}`,
      headers: { Authorization: `Bearer ${token}` },
    });
  });
