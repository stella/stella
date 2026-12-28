import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { CatalogueSkill } from "@/lib/knowledge/catalogue-types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { cleanup, renderHook } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { useInstallEntry } = await import("./use-install-entry");

const INSTALL = "/v1/catalogue/install-skill";
const client = new QueryClient({
  defaultOptions: { mutations: { retry: false } },
});

const skill = (slug: string): CatalogueSkill => ({
  author: "Example Author",
  binding: null,
  editableSkillId: null,
  ownSkill: null,
  skillIcon: null,
  chatSkillId: null,
  cost: "free",
  description: "Reviews a notice.",
  displayName: slug,
  enabled: null,
  icon: null,
  installedConnectorSlug: null,
  installedSkillId: null,
  installState: "available",
  invocation: null,
  isLocked: false,
  isRecommendedForOrg: false,
  jurisdictions: [],
  kind: "skill",
  license: "MIT",
  setup: "none",
  slug,
  tags: [],
});

afterEach(cleanup);
afterAll(async () => {
  client.clear();
  await unregisterDomEnvironment();
});

test("a skill added again after a lost answer repeats its request, another skill sends its own", async () => {
  const keys: (string | null)[] = [];
  const sent = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname !== INSTALL) {
          return Response.json(null);
        }
        keys.push(request.headers.get("Idempotency-Key"));
        if (keys.length === 1) {
          throw new TypeError("The answer was lost");
        }
        return Response.json({
          id: "019a0000-0000-7000-8000-000000000101",
          slug: "notice-review",
        });
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const { result } = renderHook(() => useInstallEntry("organization"), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    const add = async (slug: string) =>
      await result.current.mutateAsync(skill(slug));

    expect(await rejectionOf(add("notice-review"))).toMatchObject({
      status: 0,
    });
    await add("lease-review");
    await add("notice-review");
    const [first, other, repeated] = keys;
    expect(first).toBeString();
    expect(repeated).toBe(first ?? null);
    expect(other).not.toBe(first ?? null);

    // Once answered, adding the skill again is a new request.
    await add("notice-review");
    expect(keys.at(3)).not.toBe(first ?? null);
  } finally {
    sent.mockRestore();
  }
});
