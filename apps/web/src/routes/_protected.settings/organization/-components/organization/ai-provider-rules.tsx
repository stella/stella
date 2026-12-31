import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { HowAIWorksSection } from "./ai-config-card.pending";
import { useProviderSettingsKnownShown } from "./ai-provider-settings-boundary";

// Billing and desktop settings have their own permissions. They stay mounted
// even when a refresh hides or removes the provider form and its rules.
export const useProviderRules = (providerSettings: ReactNode) => {
  const [target, setTarget] = useState<HTMLUListElement | null>(null);
  // A portal does not inherit the boundary's hidden attribute. Gate its
  // destination with the same confirmed read, including failed refreshes.
  const shown = useProviderSettingsKnownShown();
  return {
    providerSettings: (
      <ProviderRulesTarget.Provider value={target}>
        {providerSettings}
      </ProviderRulesTarget.Provider>
    ),
    providerRules: (
      <li hidden={!shown}>
        <ul ref={setTarget} className="divide-y" />
      </li>
    ),
  };
};

const ProviderRulesTarget = createContext<HTMLUListElement | null | undefined>(
  undefined,
);

// Rules still belong to the form with its one save and navigation guard.
export const ProviderRules = ({ children }: { children: ReactNode }) => {
  const target = useContext(ProviderRulesTarget);
  if (target === undefined) {
    return <HowAIWorksSection>{children}</HowAIWorksSection>;
  }
  return target === null ? null : createPortal(children, target);
};
