import { expect, test } from "bun:test";

import {
  AUTH_LOGIN,
  authenticationDatabaseUrl,
  authenticationPoolSettings,
} from "@/api/db-url";

test("the adapter shares the process connection budget", () => {
  const settings = { DATABASE_ROOT_POOL_MAX: "12" };
  expect(authenticationPoolSettings(settings)).toEqual({});
  const isolated = {
    ...settings,
    AUTH_DATABASE_LOGIN: AUTH_LOGIN,
    AUTH_DATABASE_PASSWORD: "fixture",
  };
  expect(authenticationPoolSettings(isolated)).toEqual({
    DATABASE_ROOT_POOL_MAX: "10",
  });
  for (const change of [
    { AUTH_DATABASE_PASSWORD: "" },
    { AUTH_DATABASE_LOGIN: undefined },
    { DATABASE_ROOT_POOL_MAX: "5" },
    { DATABASE_ROOT_POOL_MAX: "6.5" },
  ]) {
    expect(() =>
      authenticationPoolSettings({ ...isolated, ...change }),
    ).toThrow("Authentication database");
  }
});

test("adapter connections preserve the database and transport settings", () => {
  const base = "postgres://other@localhost:5432/example?sslmode=require";
  const password = "fixture%40:@/+#";
  const url = new URL(authenticationDatabaseUrl(base, password));
  expect(url.username).toBe(AUTH_LOGIN);
  expect(decodeURIComponent(url.password)).toBe(password);
  expect(url.pathname).toBe("/example");
  expect(url.search).toBe("?sslmode=require");
  expect(() =>
    authenticationDatabaseUrl(`${base}&user=other`, password),
  ).toThrow("Unexpected authentication database connection option");
});
