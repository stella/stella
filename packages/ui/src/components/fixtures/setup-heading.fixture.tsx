import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { SetupHeading } from "../setup-frame";

export type FixtureTitle = { lang: string; title: string };

declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- Window is augmented, not defined
  interface Window {
    /** Draws every title at once, each in a phone's text column. */
    showSetupTitles: (titles: FixtureTitle[]) => void;
  }
}

const root = createRoot(
  document.querySelector("#root") ?? panic("Missing fixture root"),
);

window.showSetupTitles = (titles) => {
  root.render(
    titles.map(({ lang, title }) => (
      <section
        className="px-6 py-4"
        dir="auto"
        key={`${lang}-${title}`}
        lang={lang}
      >
        <SetupHeading reason={title} title={title} />
      </section>
    )),
  );
};
