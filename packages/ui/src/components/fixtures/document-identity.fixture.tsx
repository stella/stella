import { createRoot } from "react-dom/client";

import { DirectionProvider } from "@base-ui/react/direction-provider";
import { panic } from "better-result";

import { InspectorRail } from "../../inspector/chrome";
import { InspectorEntityTab } from "../../inspector/entity-tab";
import {
  DocumentIdentityBadge,
  DocumentRailReference,
} from "../document-identity-badge";
import { TooltipProvider } from "../tooltip";

const LOCALE =
  new URL(window.location.href).searchParams.get("lang") === "ar" ? "ar" : "en";
const DIRECTION = LOCALE === "ar" ? "rtl" : "ltr";
const TITLE =
  LOCALE === "ar"
    ? "172/2026 Sb., قانون السجلات العامة"
    : "172/2026 Sb., zákon o veřejných listinách";
document.documentElement.lang = LOCALE;
document.documentElement.dir = DIRECTION;

const Fixture = () => (
  <DirectionProvider direction={DIRECTION}>
    <TooltipProvider>
      <main className="flex flex-col gap-4 p-4">
        {/* The query uses the badge's character width, which varies by font. */}
        <section
          data-testid="narrow"
          className="text-3xs font-mono font-semibold tabular-nums"
          style={{ width: "7ch" }}
        >
          <DocumentIdentityBadge
            identity={{ kind: "statute", number: "172", year: "2026" }}
            title={TITLE}
          />
        </section>
        <section
          data-testid="room"
          className="text-3xs font-mono font-semibold tabular-nums"
          style={{ width: "9ch" }}
        >
          <DocumentIdentityBadge
            identity={{ kind: "statute", number: "172", year: "2026" }}
            title={TITLE}
          />
        </section>
        <section data-testid="wide" className="w-40">
          <DocumentIdentityBadge
            identity={{ kind: "statute", number: "172", year: "2026" }}
            title={TITLE}
          />
        </section>
        <InspectorRail data-testid="rail" className="flex">
          <InspectorEntityTab
            active
            label={TITLE}
            inactiveIcon="legible"
            icon={
              <DocumentRailReference
                identity={{
                  kind: "statute",
                  caption: "§ 47",
                  number: "172",
                  year: "2026",
                }}
              />
            }
          />
          <InspectorEntityTab
            active={false}
            label={TITLE}
            inactiveIcon="legible"
            icon={
              <DocumentRailReference
                identity={{
                  kind: "statute",
                  caption: "§ 47",
                  number: "12345",
                  year: "2001",
                }}
              />
            }
          />
          <InspectorEntityTab
            active
            label="Supreme Court of the United States"
            inactiveIcon="legible"
            icon={
              <DocumentIdentityBadge
                identity={{
                  kind: "decision",
                  courtAbbreviation: "SCOTUS",
                  courtTier: "supreme",
                }}
              />
            }
          />
          <InspectorEntityTab
            active={false}
            label="Ústavní soud"
            inactiveIcon="legible"
            icon={
              <DocumentIdentityBadge
                identity={{
                  kind: "decision",
                  courtAbbreviation: "ÚS",
                  courtTier: "constitutional",
                }}
              />
            }
          />
          <InspectorEntityTab
            active={false}
            label="ÚOHS-R0159/2026/VZ"
            inactiveIcon="legible"
            icon={
              <DocumentRailReference
                identity={{
                  kind: "caseNumber",
                  caseNumber: "ÚOHS-R0159/2026/VZ",
                }}
              />
            }
          />
        </InspectorRail>
      </main>
    </TooltipProvider>
  </DirectionProvider>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Document identity fixture root missing");
}
createRoot(root).render(<Fixture />);
