import { describe, expect, test } from "bun:test";

import { desktopPresenceSchema } from "@stll/api-contract/desktop-presence";
import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import type { ComputerAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";

import {
  canRunAIAction,
  canStartChat,
  isCapabilityActionVisible,
  resolveActionCapabilities,
} from "./action-capabilities.logic";
import type {
  ActionDescriptor,
  Capability,
  CapabilityReason,
  CapabilitySettingsRoute,
} from "./action-capabilities.logic";

const cases = {
  ai: { reason: "aiMissing", route: "/settings/organization/ai" },
  chat: { reason: "aiMissing", route: "/settings/organization/ai" },
  deepl: { reason: "deeplMissing", route: "/settings/organization/ai" },
  translation: {
    reason: "translationMissing",
    route: "/settings/organization/ai",
  },
  ocr: { reason: "ocrUnavailable", route: "/settings/organization/ai" },
  desktop: {
    reason: "desktopUnavailable",
    route: "/settings/account/connections",
  },
  verification: {
    reason: "featureUnavailable",
    route: "/settings/account/beta",
  },
  legalLists: { reason: "featureUnavailable", route: "/settings/account/beta" },
} as const satisfies Record<
  Capability,
  { reason: CapabilityReason; route: CapabilitySettingsRoute }
>;
const observedDesktop = (enabled: boolean | undefined) => {
  if (enabled === undefined) {
    return undefined;
  }
  return enabled ? ("current" as const) : ("none" as const);
};
const observedOcr = (enabled: boolean | undefined) => {
  if (enabled === undefined) {
    return undefined;
  }
  return enabled
    ? DOCUMENT_OCR_AVAILABILITY.live
    : DOCUMENT_OCR_AVAILABILITY.unconfigured;
};
const observations = (enabled: boolean | undefined) => ({
  role: "member",
  ai: enabled,
  deepl: enabled,
  ocr: observedOcr(enabled),
  desktop: observedDesktop(enabled),
  settings:
    enabled === undefined
      ? undefined
      : {
          capabilities: {
            "legal-lists": {
              status: enabled ? ("enabled" as const) : ("hidden" as const),
            },
            "list-verification": {
              status: enabled ? ("enabled" as const) : ("hidden" as const),
            },
          },
          declaredFeatureIds: ["legal-lists", "list-verification"],
          deploymentFeatures: { legalLists: enabled, invoiceLinks: true },
        },
});
for (const [capability, expected] of Object.entries(cases)) {
  describe(`${capability} admission`, () => {
    test("explicitly available prerequisites admit the flow", () => {
      expect(
        Object.entries(
          resolveActionCapabilities(observations(true)).capabilities,
        )
          .find(([key]) => key === capability)
          ?.at(1),
      ).toEqual({ type: "available" });
    });
    test("missing prerequisites deny precisely while pending observations stay reserved", () => {
      expect(
        Object.entries(
          resolveActionCapabilities(observations(false)).capabilities,
        )
          .find(([key]) => key === capability)
          ?.at(1),
      ).toEqual(
        capability === "desktop"
          ? { type: "available" }
          : {
              type: "unavailable",
              reason: expected.reason,
              settingsLink: expected.route,
            },
      );
      expect(
        Object.entries(
          resolveActionCapabilities(observations(undefined)).capabilities,
        )
          .find(([key]) => key === capability)
          ?.at(1),
      ).toEqual({ type: "pending" });
    });
  });
}
test("only organization owners and administrators receive configuration controls", () => {
  for (const role of [...ORGANIZATION_ROLE_NAMES, "guest", undefined]) {
    expect(
      resolveActionCapabilities({ ...observations(false), role }).role,
    ).toBe(role === "owner" || role === "admin" ? "admin" : "member");
  }
});
test("translation accepts either configured provider but never assumes an unknown provider is available", () => {
  for (const ai of [true, false, undefined]) {
    for (const deepl of [true, false, undefined]) {
      const result = resolveActionCapabilities({
        ...observations(false),
        ai,
        deepl,
      }).capabilities.translation;
      let expected: "available" | "pending" | "unavailable" = "unavailable";
      if (ai === true || deepl === true) {
        expected = "available";
      } else if (ai === undefined || deepl === undefined) {
        expected = "pending";
      }
      expect(result.type).toBe(expected);
      if (result.type === "unavailable") {
        expect(result.reason).toBe("translationMissing");
      }
    }
  }
});

test("translation remains available when either provider is ready", () => {
  const error = { status: "error" } as const;
  for (const [ai, deepl, expected] of [
    [true, error, "available"],
    [error, true, "available"],
    [undefined, error, "pending"],
    [false, true, "available"],
  ] as const) {
    expect(
      resolveActionCapabilities({
        ...observations(false),
        ai,
        deepl,
      }).capabilities.translation.type,
    ).toBe(expected);
  }
});

const COMPUTER_STATES = {
  ready: { status: "ready" },
  needs_login: { status: "needs_login" },
  limited: { status: "limited", resetsAt: null },
  harness_unavailable: { status: "harness_unavailable" },
  offline: { status: "offline" },
  none: { status: "none" },
  organization_off: { status: "organization_off" },
  feature_off: { status: "feature_off" },
  not_permitted: { status: "not_permitted" },
  unreadable: { status: "unreadable" },
} as const satisfies {
  [TStatus in ComputerAIAvailability["status"]]: Extract<
    ComputerAIAvailability,
    { status: TStatus }
  >;
};

describe("an AI action", () => {
  for (const computer of Object.values(COMPUTER_STATES)) {
    test(`without a cloud model, by a computer that is ${computer.status}`, () => {
      const availability = aiUnavailableResponse({ computer });
      for (const kind of OWNED_COMPLETION_KINDS) {
        expect(canRunAIAction(availability, kind)).toBe(
          computer.status === "ready",
        );
      }
      expect(canRunAIAction(availability, "workflow.start")).toBe(false);
      // The server names the kinds a computer runs; the client does not guess.
      expect(
        canRunAIAction(
          { ...availability, computerActionKinds: ["workflow.start"] },
          "workflow.start",
        ),
      ).toBe(computer.status === "ready");
    });

    test(`a cloud model runs it whatever the computer: ${computer.status}`, () => {
      const availability = { ...aiAvailableResponse(), computer };
      expect(canRunAIAction(availability, "workflow.start")).toBe(true);
      expect(canRunAIAction(availability, "versions.summarize")).toBe(true);
    });
  }
});

type ChatAvailability = ReturnType<
  typeof resolveActionCapabilities
>["capabilities"]["chat"];

describe("a new chat", () => {
  const opens = { type: "available" } as const satisfies ChatAvailability;
  const denied = (reason: CapabilityReason) =>
    ({
      type: "unavailable",
      reason,
      settingsLink: "/settings/organization/ai",
    }) as const satisfies ChatAvailability;
  const computers = {
    ready: { computer: { status: "ready" }, chat: opens },
    needs_login: { computer: { status: "needs_login" }, chat: opens },
    limited: { computer: { status: "limited", resetsAt: null }, chat: opens },
    harness_unavailable: {
      computer: { status: "harness_unavailable" },
      chat: opens,
    },
    offline: { computer: { status: "offline" }, chat: opens },
    none: { computer: { status: "none" }, chat: denied("aiMissing") },
    organization_off: {
      computer: { status: "organization_off" },
      chat: denied("aiMissing"),
    },
    feature_off: {
      computer: { status: "feature_off" },
      chat: denied("aiMissing"),
    },
    not_permitted: {
      computer: { status: "not_permitted" },
      chat: denied("aiMissing"),
    },
    unreadable: {
      computer: { status: "unreadable" },
      chat: denied("availabilityUnknown"),
    },
  } as const satisfies {
    [TStatus in ComputerAIAvailability["status"]]: {
      computer: Extract<ComputerAIAvailability, { status: TStatus }>;
      chat: ChatAvailability;
    };
  };

  for (const { computer, chat } of Object.values(computers)) {
    test(`without a cloud model, by a computer that is ${computer.status}`, () => {
      const resolved = resolveActionCapabilities({
        ...observations(false),
        chat: canStartChat(aiUnavailableResponse({ computer })),
      });
      expect(resolved.capabilities.chat).toEqual(chat);
      expect(resolved.capabilities.ai).toEqual(denied("aiMissing"));
    });

    test(`a cloud model opens it whatever the computer: ${computer.status}`, () => {
      expect(canStartChat({ ...aiAvailableResponse(), computer })).toBe(true);
    });
  }
});

test("OCR admits live and batched deployments and keeps the status for the action", () => {
  for (const status of Object.values(DOCUMENT_OCR_AVAILABILITY)) {
    const resolved = resolveActionCapabilities({
      ...observations(false),
      ocr: status,
    });
    expect(resolved.documentOcr).toBe(status);
    expect(resolved.capabilities.ocr).toEqual(
      status === DOCUMENT_OCR_AVAILABILITY.unconfigured
        ? {
            type: "unavailable",
            reason: "ocrUnavailable",
            settingsLink: "/settings/organization/ai",
          }
        : { type: "available" },
    );
  }
  expect(
    resolveActionCapabilities({ ...observations(false), ocr: undefined })
      .documentOcr,
  ).toBeUndefined();
});

test("every observed desktop state reaches the owning recovery gate", () => {
  for (const option of desktopPresenceSchema.options) {
    const desktop = option.entries.type.literal;
    expect(
      resolveActionCapabilities({ ...observations(false), desktop })
        .capabilities.desktop,
    ).toEqual({ type: "available" });
  }
});

test("capability visibility shares one role and availability policy", () => {
  for (const role of ORGANIZATION_ROLE_NAMES) {
    for (const enabled of [true, false, undefined]) {
      const resolved = resolveActionCapabilities({
        ...observations(enabled),
        role,
      });
      expect(isCapabilityActionVisible({ capability: null }, resolved)).toBe(
        true,
      );
      const isCapability = (value: string): value is Capability =>
        Object.hasOwn(resolved.capabilities, value);
      for (const [capability, availability] of Object.entries(
        resolved.capabilities,
      )) {
        if (!isCapability(capability)) {
          throw new Error("Unexpected capability");
        }
        const action: ActionDescriptor =
          capability === "ai"
            ? { capability, actionKind: "versions.summarize" }
            : { capability };
        expect(isCapabilityActionVisible(action, resolved)).toBe(
          availability.type !== "pending" &&
            (resolved.role === "admin" || availability.type === "available"),
        );
      }
    }
  }
});
