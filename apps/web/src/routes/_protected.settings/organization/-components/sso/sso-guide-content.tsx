import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  List,
  ListGroup,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";

import type { TranslationKey } from "@/i18n/types";
import type { SsoSetupKind } from "@/routes/_protected.settings/-organization.sso-search.logic";

import type {
  SamlServiceProviderUrls,
  SSO_GUIDE_STEPS,
  SsoGuideStep,
} from "./sso-setup.logic";
import { CopyValueField, useGuideRichText } from "./sso-shared";

/*
 * What each provider's guide says on each step. The texts name the
 * identity provider's own screens and fields in bold, as its admin console
 * shows them; the attribute names are the ones stella reads from a SAML
 * assertion: Entra ID's default claims for Entra ID, `email`, `givenName` and
 * `surname` for the others. The Name ID is the account's key, so each guide
 * asks for one that never changes (Entra ID: stella asks for it, see
 * `SAML_FAMILY_SETTINGS` in the API).
 */

type GuideStepLabels = { rail: TranslationKey; title: TranslationKey };

/** The rail label and heading of every step of every guide. */
const GUIDE_STEP_LABELS = {
  entra: {
    createApp: {
      rail: "settings.organization.sso.entra.createAppRail",
      title: "settings.organization.sso.entra.createAppTitle",
    },
    spValues: {
      rail: "settings.organization.sso.entra.spValuesRail",
      title: "settings.organization.sso.entra.spValuesTitle",
    },
    attributes: {
      rail: "settings.organization.sso.entra.attributesRail",
      title: "settings.organization.sso.entra.attributesTitle",
    },
    assign: {
      rail: "settings.organization.sso.entra.assignRail",
      title: "settings.organization.sso.entra.assignTitle",
    },
    connect: {
      rail: "settings.organization.sso.entra.connectRail",
      title: "settings.organization.sso.entra.connectTitle",
    },
    test: {
      rail: "settings.organization.sso.wizard.testTitle",
      title: "settings.organization.sso.wizard.testTitle",
    },
  },
  google: {
    createApp: {
      rail: "settings.organization.sso.google.createAppRail",
      title: "settings.organization.sso.google.createAppTitle",
    },
    downloadMetadata: {
      rail: "settings.organization.sso.google.downloadRail",
      title: "settings.organization.sso.google.downloadTitle",
    },
    spValues: {
      rail: "settings.organization.sso.google.spValuesRail",
      title: "settings.organization.sso.google.spValuesTitle",
    },
    attributes: {
      rail: "settings.organization.sso.google.attributesRail",
      title: "settings.organization.sso.google.attributesTitle",
    },
    assign: {
      rail: "settings.organization.sso.google.assignRail",
      title: "settings.organization.sso.google.assignTitle",
    },
    connect: {
      rail: "settings.organization.sso.google.connectRail",
      title: "settings.organization.sso.google.connectTitle",
    },
    test: {
      rail: "settings.organization.sso.wizard.testTitle",
      title: "settings.organization.sso.wizard.testTitle",
    },
  },
  okta: {
    createApp: {
      rail: "settings.organization.sso.okta.createAppRail",
      title: "settings.organization.sso.okta.createAppTitle",
    },
    spValues: {
      rail: "settings.organization.sso.okta.spValuesRail",
      title: "settings.organization.sso.okta.spValuesTitle",
    },
    attributes: {
      rail: "settings.organization.sso.okta.attributesRail",
      title: "settings.organization.sso.okta.attributesTitle",
    },
    assign: {
      rail: "settings.organization.sso.okta.assignRail",
      title: "settings.organization.sso.okta.assignTitle",
    },
    connect: {
      rail: "settings.organization.sso.okta.connectRail",
      title: "settings.organization.sso.okta.connectTitle",
    },
    test: {
      rail: "settings.organization.sso.wizard.testTitle",
      title: "settings.organization.sso.wizard.testTitle",
    },
  },
  saml: {
    createApp: {
      rail: "settings.organization.sso.saml.createAppRail",
      title: "settings.organization.sso.saml.createAppTitle",
    },
    spValues: {
      rail: "settings.organization.sso.saml.spValuesRail",
      title: "settings.organization.sso.saml.spValuesTitle",
    },
    attributes: {
      rail: "settings.organization.sso.saml.attributesRail",
      title: "settings.organization.sso.saml.attributesTitle",
    },
    assign: {
      rail: "settings.organization.sso.saml.assignRail",
      title: "settings.organization.sso.saml.assignTitle",
    },
    connect: {
      rail: "settings.organization.sso.saml.connectRail",
      title: "settings.organization.sso.saml.connectTitle",
    },
    test: {
      rail: "settings.organization.sso.wizard.testTitle",
      title: "settings.organization.sso.wizard.testTitle",
    },
  },
  oidc: {
    createApp: {
      rail: "settings.organization.sso.oidc.createAppRail",
      title: "settings.organization.sso.oidc.createAppTitle",
    },
    connect: {
      rail: "settings.organization.sso.oidc.connectRail",
      title: "settings.organization.sso.oidc.connectTitle",
    },
    redirect: {
      rail: "settings.organization.sso.oidc.redirectRail",
      title: "settings.organization.sso.oidc.redirectTitle",
    },
    test: {
      rail: "settings.organization.sso.wizard.testTitle",
      title: "settings.organization.sso.wizard.testTitle",
    },
  },
} as const satisfies {
  [Kind in SsoSetupKind]: Record<
    (typeof SSO_GUIDE_STEPS)[Kind][number],
    GuideStepLabels
  >;
};

/** A step's rail label and heading in a kind's guide. */
export const guideStepLabels = (
  kind: SsoSetupKind,
  step: SsoGuideStep,
): GuideStepLabels => {
  const labels: Partial<Record<SsoGuideStep, GuideStepLabels>> =
    GUIDE_STEP_LABELS[kind];
  return (
    labels[step] ?? panic(`The ${kind} SSO guide has no ${step} step labels`)
  );
};

/** An ordered list of instructions; `href` is the link a sentence names. */
type InstructionList = { items: readonly TranslationKey[]; href?: string };

const ENTRA_ADMIN_CENTER = "https://entra.microsoft.com";
const GOOGLE_ADMIN_CONSOLE = "https://admin.google.com";

const CREATE_APP = {
  entra: {
    href: ENTRA_ADMIN_CENTER,
    items: [
      "settings.organization.sso.entra.createApp1",
      "settings.organization.sso.entra.createApp2",
      "settings.organization.sso.entra.createApp3",
      "settings.organization.sso.entra.createApp4",
    ],
  },
  google: {
    href: GOOGLE_ADMIN_CONSOLE,
    items: [
      "settings.organization.sso.google.createApp1",
      "settings.organization.sso.google.createApp2",
      "settings.organization.sso.google.createApp3",
    ],
  },
  okta: {
    items: [
      "settings.organization.sso.okta.createApp1",
      "settings.organization.sso.okta.createApp2",
      "settings.organization.sso.okta.createApp3",
      "settings.organization.sso.okta.createApp4",
    ],
  },
  saml: {
    items: ["settings.organization.sso.saml.createApp1"],
  },
  oidc: {
    items: [
      "settings.organization.sso.oidc.createApp1",
      "settings.organization.sso.oidc.createApp2",
      "settings.organization.sso.oidc.createApp3",
      "settings.organization.sso.oidc.createApp4",
      "settings.organization.sso.oidc.createApp5",
    ],
  },
} as const satisfies Record<SsoSetupKind, InstructionList>;

const ASSIGN = {
  entra: {
    items: [
      "settings.organization.sso.entra.assign1",
      "settings.organization.sso.entra.assign2",
      "settings.organization.sso.entra.assign3",
    ],
  },
  google: {
    items: [
      "settings.organization.sso.google.assign1",
      "settings.organization.sso.google.assign2",
      "settings.organization.sso.google.assign3",
    ],
  },
  okta: {
    items: [
      "settings.organization.sso.okta.assign1",
      "settings.organization.sso.okta.assign2",
      "settings.organization.sso.okta.assign3",
    ],
  },
  saml: { items: ["settings.organization.sso.saml.assign1"] },
} as const satisfies Record<Exclude<SsoSetupKind, "oidc">, InstructionList>;

const GOOGLE_DOWNLOAD = {
  items: [
    "settings.organization.sso.google.download1",
    "settings.organization.sso.google.download2",
  ],
} as const satisfies InstructionList;

/** Which of stella's values a field takes. */
type SpValue = keyof SamlServiceProviderUrls;

/**
 * A field's name: the identity provider's own label, which its console
 * shows in English, or a translated one for the generic guide.
 */
type SpFieldLabel =
  { type: "console"; text: string } | { type: "message"; key: TranslationKey };

type SpField = {
  label: SpFieldLabel;
  note?: TranslationKey;
  value: SpValue;
};

type SpValuesContent = {
  intro: TranslationKey;
  fields: readonly SpField[];
  after?: TranslationKey;
};

const SP_VALUES = {
  entra: {
    intro: "settings.organization.sso.entra.spValuesIntro",
    fields: [
      {
        label: { type: "console", text: "Identifier (Entity ID)" },
        note: "settings.organization.sso.entra.entityIdNote",
        value: "entityId",
      },
      {
        label: {
          type: "console",
          text: "Reply URL (Assertion Consumer Service URL)",
        },
        note: "common.required",
        value: "acsUrl",
      },
      {
        label: { type: "console", text: "Sign on URL" },
        note: "settings.organization.sso.entra.signOnNote",
        value: "launchUrl",
      },
    ],
  },
  google: {
    intro: "settings.organization.sso.google.spValuesIntro",
    fields: [
      {
        label: { type: "console", text: "ACS URL" },
        note: "common.required",
        value: "acsUrl",
      },
      {
        label: { type: "console", text: "Entity ID" },
        note: "common.required",
        value: "entityId",
      },
      {
        label: { type: "console", text: "Start URL" },
        note: "settings.organization.sso.wizard.optionalField",
        value: "launchUrl",
      },
    ],
    after: "settings.organization.sso.google.spValuesAfter",
  },
  okta: {
    intro: "settings.organization.sso.okta.spValuesIntro",
    fields: [
      {
        label: { type: "console", text: "Single sign-on URL" },
        note: "common.required",
        value: "acsUrl",
      },
      {
        label: { type: "console", text: "Audience URI (SP Entity ID)" },
        note: "common.required",
        value: "entityId",
      },
    ],
    after: "settings.organization.sso.okta.spValuesAfter",
  },
  saml: {
    intro: "settings.organization.sso.saml.spValuesIntro",
    fields: [
      {
        label: {
          type: "message",
          key: "settings.organization.sso.saml.entityIdLabel",
        },
        note: "common.required",
        value: "entityId",
      },
      {
        label: {
          type: "message",
          key: "settings.organization.sso.saml.acsUrlLabel",
        },
        note: "common.required",
        value: "acsUrl",
      },
      {
        label: {
          type: "message",
          key: "settings.organization.sso.saml.signInUrlLabel",
        },
        note: "settings.organization.sso.wizard.optionalField",
        value: "launchUrl",
      },
    ],
    after: "settings.organization.sso.saml.spValuesAfter",
  },
} as const satisfies Record<Exclude<SsoSetupKind, "oidc">, SpValuesContent>;

type AttributeRow = {
  stella: TranslationKey;
  name: string;
  /** Where the identity provider takes the value from. */
  source?: string;
};

type AttributesContent = {
  intro: TranslationKey;
  rows: readonly AttributeRow[];
};

const ATTRIBUTES = {
  entra: {
    intro: "settings.organization.sso.entra.attributesIntro",
    rows: [
      {
        stella: "settings.organization.sso.wizard.attributeEmail",
        name: "emailaddress",
        source: "user.mail",
      },
      {
        stella: "settings.organization.sso.wizard.attributeGivenName",
        name: "givenname",
        source: "user.givenname",
      },
      {
        stella: "settings.organization.sso.wizard.attributeSurname",
        name: "surname",
        source: "user.surname",
      },
    ],
  },
  google: {
    intro: "settings.organization.sso.google.attributesIntro",
    rows: [
      {
        stella: "settings.organization.sso.wizard.attributeEmail",
        name: "email",
        source: "Primary email",
      },
      {
        stella: "settings.organization.sso.wizard.attributeGivenName",
        name: "givenName",
        source: "First name",
      },
      {
        stella: "settings.organization.sso.wizard.attributeSurname",
        name: "surname",
        source: "Last name",
      },
    ],
  },
  okta: {
    intro: "settings.organization.sso.okta.attributesIntro",
    rows: [
      {
        stella: "settings.organization.sso.wizard.attributeEmail",
        name: "email",
        source: "user.email",
      },
      {
        stella: "settings.organization.sso.wizard.attributeGivenName",
        name: "givenName",
        source: "user.firstName",
      },
      {
        stella: "settings.organization.sso.wizard.attributeSurname",
        name: "surname",
        source: "user.lastName",
      },
    ],
  },
  saml: {
    intro: "settings.organization.sso.saml.attributesIntro",
    rows: [
      {
        stella: "settings.organization.sso.wizard.attributeEmail",
        name: "email",
      },
      {
        stella: "settings.organization.sso.wizard.attributeGivenName",
        name: "givenName",
      },
      {
        stella: "settings.organization.sso.wizard.attributeSurname",
        name: "surname",
      },
    ],
  },
} as const satisfies Record<Exclude<SsoSetupKind, "oidc">, AttributesContent>;

/** Numbered instructions, each sentence with its bold names and link. */
const Instructions = ({ href, items }: InstructionList) => {
  const { t, tags } = useGuideRichText();
  return (
    <ol className="text-foreground flex list-decimal flex-col gap-3 ps-5 text-sm marker:font-medium">
      {items.map((key) => (
        <li className="ps-1" key={key}>
          {t.rich(key, tags(href))}
        </li>
      ))}
    </ol>
  );
};

/** A guide's intro sentence. */
export const GuideIntro = ({ messageKey }: { messageKey: TranslationKey }) => {
  const { t, tags } = useGuideRichText();
  return (
    <p className="text-muted-foreground text-sm">
      {t.rich(messageKey, tags())}
    </p>
  );
};

/** The instruction-only steps of a guide. */
export const InstructionStep = ({
  kind,
  step,
}: {
  kind: SsoSetupKind;
  step: Extract<SsoGuideStep, "createApp" | "downloadMetadata" | "assign">;
}) => {
  switch (step) {
    case "createApp":
      return <Instructions {...CREATE_APP[kind]} />;
    case "downloadMetadata":
      return <Instructions {...GOOGLE_DOWNLOAD} />;
    case "assign":
      return kind === "oidc" ? null : <Instructions {...ASSIGN[kind]} />;
    default:
      step satisfies never;
      return panic(`Unhandled SSO instruction step ${String(step)}`);
  }
};

/** stella's service-provider values, each with its Copy. */
export const SpValuesStep = ({
  kind,
  urls,
}: {
  kind: Exclude<SsoSetupKind, "oidc">;
  urls: SamlServiceProviderUrls;
}) => {
  const t = useTranslations();
  const content: SpValuesContent = SP_VALUES[kind];
  return (
    <div className="flex flex-col gap-5">
      <GuideIntro messageKey={content.intro} />
      <div className="flex flex-col gap-4">
        {content.fields.map((field) => (
          <CopyValueField
            key={field.value}
            label={
              field.label.type === "console"
                ? field.label.text
                : t(field.label.key)
            }
            note={field.note === undefined ? undefined : t(field.note)}
            value={urls[field.value]}
          />
        ))}
      </div>
      {content.after !== undefined && <GuideIntro messageKey={content.after} />}
      <p className="text-muted-foreground text-xs">
        {t("settings.organization.sso.wizard.spValuesNote")}
      </p>
    </div>
  );
};

/** The attributes stella reads and where the provider takes them from. */
export const AttributesStep = ({
  kind,
}: {
  kind: Exclude<SsoSetupKind, "oidc">;
}) => {
  const t = useTranslations();
  const content: AttributesContent = ATTRIBUTES[kind];
  return (
    <div className="flex flex-col gap-5">
      <GuideIntro messageKey={content.intro} />
      <ListGroup>
        <List>
          {content.rows.map((row) => (
            <ListItem key={row.name}>
              <ListItemContent>
                <ListItemTitle>{t(row.stella)}</ListItemTitle>
                <ListItemDescription dir="ltr" variant="code">
                  {row.source === undefined
                    ? t("settings.organization.sso.wizard.attributeNameValue", {
                        name: row.name,
                      })
                    : t("settings.organization.sso.wizard.attributeMapping", {
                        name: row.name,
                        source: row.source,
                      })}
                </ListItemDescription>
              </ListItemContent>
            </ListItem>
          ))}
        </List>
      </ListGroup>
    </div>
  );
};

/** A guide's intro to its connect step. */
export const CONNECT_INTRO = {
  entra: "settings.organization.sso.entra.connectIntro",
  google: "settings.organization.sso.google.connectIntro",
  okta: "settings.organization.sso.okta.connectIntro",
  saml: "settings.organization.sso.saml.connectIntro",
  oidc: "settings.organization.sso.oidc.connectIntro",
} as const satisfies Record<SsoSetupKind, TranslationKey>;

/**
 * The id a SAML connection saves under and the values built from it, at the
 * step that saves: what the identity provider was given must match them, and
 * a setup continued from another administrator's link keeps that link's id.
 */
export const SamlConnectionCheck = ({
  kind,
  providerId,
  urls,
}: {
  kind: Exclude<SsoSetupKind, "oidc">;
  providerId: string;
  urls: SamlServiceProviderUrls;
}) => {
  const t = useTranslations();
  const checked = SP_VALUES[kind].fields.filter(
    (field) => field.value === "entityId" || field.value === "acsUrl",
  );
  return (
    <section className="flex flex-col gap-4">
      <p className="text-muted-foreground text-sm">
        {t("settings.organization.sso.connect.connectionCheck")}
      </p>
      <CopyValueField
        label={t("settings.organization.sso.connect.connectionIdLabel")}
        value={providerId}
      />
      {checked.map((field) => (
        <CopyValueField
          key={field.value}
          label={
            field.label.type === "console"
              ? field.label.text
              : t(field.label.key)
          }
          value={urls[field.value]}
        />
      ))}
    </section>
  );
};
