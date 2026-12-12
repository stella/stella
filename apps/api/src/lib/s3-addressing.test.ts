import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { describe, expect, test } from "bun:test";

import {
  s3ForcePathStyle,
  signedObjectOrigin,
} from "@stll/api-contract/s3-addressing";

const AWS_ENDPOINT = "https://s3.eu-west-1.amazonaws.com";
const SELF_HOSTED_ENDPOINT = "https://objects.example.test/storage";

/** The origin of a link the SDK signs with the API's client settings. */
const signerOrigin = async (endpoint: string, bucket: string) => {
  const client = new S3Client({
    region: "eu-west-1",
    endpoint,
    forcePathStyle: s3ForcePathStyle(endpoint),
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  const url = await getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: "files/scan.png" }),
    { expiresIn: 60 },
  );
  return new URL(url).origin;
};

describe("the origin a signed object link points at", () => {
  test.each([
    [AWS_ENDPOINT, "documents", "https://documents.s3.eu-west-1.amazonaws.com"],
    [AWS_ENDPOINT, "my.documents", "https://s3.eu-west-1.amazonaws.com"],
    [AWS_ENDPOINT, "Documents_2026", "https://s3.eu-west-1.amazonaws.com"],
    [AWS_ENDPOINT, "ab", "https://s3.eu-west-1.amazonaws.com"],
    [AWS_ENDPOINT, "-documents", "https://s3.eu-west-1.amazonaws.com"],
    [SELF_HOSTED_ENDPOINT, "documents", "https://objects.example.test"],
    [SELF_HOSTED_ENDPOINT, "my.documents", "https://objects.example.test"],
  ])(
    "%s with bucket %s is %s, as the SDK signs it",
    async (endpoint, bucket, origin) => {
      expect(signedObjectOrigin({ endpoint, bucket })).toBe(origin);
      expect(await signerOrigin(endpoint, bucket)).toBe(origin);
    },
  );
});
