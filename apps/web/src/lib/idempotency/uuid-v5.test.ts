import { expect, test } from "bun:test";

import { createUuidV5 } from "@/lib/idempotency/uuid-v5";

test("creates RFC 9562 version 5 UUIDs matching standard test vectors", () => {
  const DNS_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
  expect(createUuidV5("www.example.com", DNS_NAMESPACE)).toBe(
    "2ed6657d-e927-568b-95e1-2665a8aea6a2",
  );
  expect(createUuidV5("hello.example.com", DNS_NAMESPACE)).toBe(
    "fdda765f-fc57-5604-a269-52a7df8164ec",
  );
  // Multi-block input (> 64 bytes) and UTF-8 bytes pinned against independent RFC 9562 calculation.
  const longInput = "právní-dokument-".repeat(10);
  expect(createUuidV5(longInput, DNS_NAMESPACE)).toBe(
    "bd7469c8-3aaf-54f1-aace-dfc184501d54",
  );
});
