// Passive regression fixture for
// `checked-stored-payload-read/checked-stored-payload-read`.

import { checkedPayloadReader } from "@/api/lib/case-law/checked-payload-reader";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";

// oxlint-disable-next-line checked-stored-payload-read/checked-stored-payload-read -- a direct read hands out bytes nothing compared
export const direct = async (key: string) => await readStoredRawFromS3(key);

// oxlint-disable-next-line checked-stored-payload-read/checked-stored-payload-read -- an alias would hide the read from this rule
export const load = readStoredRawFromS3;

// expect-clean: checked-stored-payload-read/checked-stored-payload-read
export const checked = async (key: string) =>
  await checkedPayloadReader(readStoredRawFromS3).read(key);
export const options = { readStoredRaw: readStoredRawFromS3 };
