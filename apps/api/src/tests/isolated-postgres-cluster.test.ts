import { expect, test } from "bun:test";

import { publishedPostgresPort } from "./isolated-postgres-cluster";

test("the fixture accepts the port Docker published on IPv4 loopback", () => {
  expect(publishedPostgresPort("127.0.0.1:43313")).toBe("43313");
  expect(publishedPostgresPort("127.0.0.1:65535")).toBe("65535");
});

test.each([
  "",
  "0.0.0.0:5432",
  "127.0.0.1:0",
  "127.0.0.1:65536",
  "127.0.0.1:5432/tcp",
  "127.0.0.1:5432\n127.0.0.1:5433",
])("rejects an unexpected PostgreSQL binding %j", (binding) => {
  expect(() => publishedPostgresPort(binding)).toThrow(
    "Unexpected PostgreSQL port binding",
  );
});
