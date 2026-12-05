import entry0 from "./compare_documents_download";
import entry1 from "./create_organization";
import entry2 from "./list_case_law_courts";
import entry3 from "./lookup_court_proceeding";
import entry4 from "./read_file_delivery_text";
import entry5 from "./read_guidance";
import entry6 from "./read_site_notes";
import entry7 from "./reformat_into_template";
import entry8 from "./reformat_into_template_download";
import entry9 from "./save_site_notes";
import entry10 from "./search";
import entry11 from "./search_across_matters";
import entry12 from "./search_case_law";
import entry13 from "./search_guidance";
import entry14 from "./search_legislation";
import entry15 from "./verify_quote";

export default {
  "compare_documents_download": entry0,
  "create_organization": entry1,
  "list_case_law_courts": entry2,
  "lookup_court_proceeding": entry3,
  "read_file_delivery_text": entry4,
  "read_guidance": entry5,
  "read_site_notes": entry6,
  "reformat_into_template": entry7,
  "reformat_into_template_download": entry8,
  "save_site_notes": entry9,
  "search": entry10,
  "search_across_matters": entry11,
  "search_case_law": entry12,
  "search_guidance": entry13,
  "search_legislation": entry14,
  "verify_quote": entry15,
} as const;
