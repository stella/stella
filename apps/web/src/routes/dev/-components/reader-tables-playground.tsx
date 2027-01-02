import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";

import "@/components/ai-suggestions/file-viewer-with-ai.css";
import { StatuteText } from "@/features/statutes/components/statute-text";

import {
  READER_TABLE_BLOCKS,
  READER_TABLE_RTL_BLOCKS,
} from "./reader-tables-fixture";

const SECTIONS = [
  { blocks: READER_TABLE_BLOCKS, language: "cs", name: "reader-tables" },
  {
    blocks: READER_TABLE_RTL_BLOCKS,
    language: "ar",
    name: "reader-tables-rtl",
  },
] as const;

/** The law reader's own text column, as wide as the page, in a chat host. */
export const ReaderTablesPlayground = () =>
  SECTIONS.map(({ blocks, language, name }) => (
    <section
      className="reader-paper"
      data-file-viewer-ai=""
      data-playground-section={name}
      key={name}
    >
      <div className="py-6" data-slot="reader-document-column">
        <StatuteText
          annotationAnchors={[]}
          blocks={blocks}
          citationWork={null}
          documentId="00000000-0000-4000-8000-000000000264"
          fulltext={null}
          language={language}
          masthead={null}
          provisionCitationCounts={new Map()}
          statuteAnchors={statuteAnchorSchemeFor("CZE")}
          statuteTitle="264/2000 Sb."
          versionCount={1}
          versionValidFrom={null}
        />
      </div>
    </section>
  ));
