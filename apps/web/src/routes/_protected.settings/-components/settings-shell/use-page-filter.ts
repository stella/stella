import { createContext, use, useState } from "react";

/** The landing on a setting the shell is making, `undefined` without one. */
const SettingLandingContext = createContext<string | undefined>(undefined);

export const SettingLandingScope = SettingLandingContext.Provider;

/**
 * What a reader typed to filter the settings on a page. Landing on a setting
 * clears it, as the filter may hide the setting.
 */
export const usePageFilter = () => {
  const landing = use(SettingLandingContext);
  const [filter, setFilter] = useState({ landing, text: "" });
  return [
    filter.landing === landing ? filter.text : "",
    (text: string) => setFilter({ landing, text }),
  ] as const;
};
