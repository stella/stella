/**
 * How the API's S3 client addresses a bucket, and so the origin a link it
 * signs points at: the page's content policy must admit exactly that origin.
 *
 * Endpoints that aren't `*.amazonaws.com` (RustFS, R2, etc.) almost always
 * need path-style addressing: the bucket lives under the path, not as a
 * subdomain. AWS supports both, and virtual-hosted style is its default.
 */
export const isAwsS3Endpoint = (endpoint: string): boolean => {
  const host = URL.parse(endpoint)?.hostname.toLowerCase();
  return (
    host !== undefined && host.includes("s3") && host.endsWith(".amazonaws.com")
  );
};

/** The client's `forcePathStyle`. */
export const s3ForcePathStyle = (endpoint: string): boolean =>
  !isAwsS3Endpoint(endpoint);

/**
 * A bucket the SDK puts in the host name: one DNS label of 3 to 63
 * lowercase letters, digits and hyphens. A dotted name, or any other, it
 * addresses path-style even when path style is not forced. This is the
 * HTTPS rule; the API's env schema refuses an `http:` endpoint that is not
 * loopback.
 */
const VIRTUAL_HOSTABLE_BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;

/** The origin of a link the API's S3 client signs for `bucket`. */
export const signedObjectOrigin = ({
  endpoint,
  bucket,
}: {
  endpoint: string;
  bucket: string;
}): string => {
  const parsed = new URL(endpoint);
  if (s3ForcePathStyle(endpoint) || !VIRTUAL_HOSTABLE_BUCKET.test(bucket)) {
    return parsed.origin;
  }
  parsed.hostname = `${bucket}.${parsed.hostname}`;
  return parsed.origin;
};
