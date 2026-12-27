import { useState } from "react";

import { useTranslations } from "use-intl";

import {
  MCP_ADVANCED_RESOURCE_SCOPES,
  MCP_DEFAULT_RESOURCE_SCOPES,
  MCP_OAUTH_PROTOCOL_SCOPES,
} from "@stll/api-contract";
import {
  isVerifiedOAuthConsentClient,
  startingSwitchedOffGroups,
} from "@stll/api-contract/oauth-consent-scopes";
import type { SwitchableOAuthScopeGroup } from "@stll/api-contract/oauth-consent-scopes";
import { Button } from "@stll/ui/button";

import {
  ConsentClientOrigin,
  ConsentClientTitle,
} from "@/components/oauth-consent/client-identity";
import { resolveConsentClientIdentity } from "@/components/oauth-consent/client-identity.logic";
import {
  ConsentDecision,
  ConsentLine,
} from "@/components/oauth-consent/consent-controls";
import { ConsentPermissions } from "@/components/oauth-consent/consent-permissions";
import { ConsentStepShell } from "@/components/oauth-consent/consent-step.pending";
import type { OAuthConsentInfo } from "@/lib/oauth-provider";

type Request = { info: OAuthConsentInfo; scopes: readonly string[] };

const DEFAULT_SCOPES = [
  ...MCP_DEFAULT_RESOURCE_SCOPES,
  ...MCP_OAUTH_PROTOCOL_SCOPES,
];

const REQUESTS = {
  Claude: {
    info: {
      client: { type: "verified", brand: "claude" },
      redirectTargets: ["claude.ai"],
      clientIdHost: "claude.ai",
      aiClientAccess: "allowed",
      heldScopes: [],
    },
    scopes: DEFAULT_SCOPES,
  },
  ChatGPT: {
    info: {
      client: { type: "verified", brand: "chatgpt" },
      redirectTargets: ["chatgpt.com"],
      clientIdHost: null,
      aiClientAccess: "allowed",
      heldScopes: [],
    },
    scopes: DEFAULT_SCOPES,
  },
  "Example connector": {
    info: {
      client: { type: "unverified", name: "Example connector" },
      redirectTargets: ["connector.example"],
      clientIdHost: null,
      aiClientAccess: "allowed",
      heldScopes: [],
    },
    scopes: ["stella:read", "stella:search"],
  },
  "Every permission": {
    info: {
      client: { type: "unverified", name: "Example connector" },
      redirectTargets: ["connector.example"],
      clientIdHost: "identity.example",
      aiClientAccess: "allowed",
      heldScopes: [],
    },
    scopes: [...MCP_ADVANCED_RESOURCE_SCOPES, ...MCP_OAUTH_PROTOCOL_SCOPES],
  },
} as const satisfies Record<string, Request>;

const startingSwitches = ({ info, scopes }: Request) => {
  const verified = isVerifiedOAuthConsentClient(info.client);
  return {
    switchedOff: startingSwitchedOffGroups({
      heldScopes: info.heldScopes,
      scopes,
      verified,
    }),
    verified,
  };
};

export const OAuthConsentPlayground = () => {
  const t = useTranslations("consent");
  const [request, setRequest] = useState<Request>(REQUESTS.Claude);
  const [switchedOff, setSwitchedOff] = useState<
    ReadonlySet<SwitchableOAuthScopeGroup>
  >(startingSwitches(request).switchedOff);
  const { info, scopes } = request;
  const starting = startingSwitches(request);
  const identity = resolveConsentClientIdentity(info, t("defaultClientName"));
  return (
    <section className="w-full" data-playground-section="oauth-consent">
      <div className="flex flex-wrap gap-2 p-2">
        {Object.entries(REQUESTS).map(([label, value]) => (
          <Button
            key={label}
            variant="ghost"
            onClick={() => {
              setRequest(value);
              setSwitchedOff(startingSwitches(value).switchedOff);
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      <div className="flex justify-center p-6">
        <ConsentStepShell
          decision={
            <ConsentDecision
              allowBlocked={null}
              hasError={false}
              isPending={false}
              onAccountSwitch={() => undefined}
              onDecide={() => undefined}
            />
          }
          line={
            <ConsentLine
              email="test@stella.dev"
              organizationName="Harbrook & Partners"
              pending={false}
            />
          }
          title={<ConsentClientTitle identity={identity} />}
        >
          <ConsentClientOrigin
            identity={identity}
            info={info}
            redirectUri={null}
          />
          <ConsentPermissions
            scopes={scopes}
            switches={{
              disabled: false,
              onSwitch: (group, on) => {
                setSwitchedOff((current) =>
                  on
                    ? new Set([...current].filter((off) => off !== group))
                    : new Set([...current, group]),
                );
              },
              startOff: starting.switchedOff.size > 0,
              switchedOff,
              verified: starting.verified,
            }}
          />
        </ConsentStepShell>
      </div>
    </section>
  );
};
