import entry0 from "./compare_documents_download";
import entry1 from "./create_organization";
import entry2 from "./list_business_registry_filings";
import entry3 from "./list_case_law_courts";
import entry4 from "./lookup_court_proceeding";
import entry5 from "./read_business_registry_filing";
import entry6 from "./read_file_delivery_text";
import entry7 from "./read_guidance";
import entry8 from "./read_site_notes";
import entry9 from "./reformat_into_template";
import entry10 from "./reformat_into_template_download";
import entry11 from "./save_site_notes";
import entry12 from "./search";
import entry13 from "./search_across_matters";
import entry14 from "./search_case_law";
import entry15 from "./search_guidance";
import entry16 from "./search_legislation";
import entry17 from "./verify_quote";

export default {
  "compare_documents_download": entry0,
  "create_organization": entry1,
  "list_business_registry_filings": entry2,
  "list_case_law_courts": entry3,
  "lookup_court_proceeding": entry4,
  "read_business_registry_filing": entry5,
  "read_file_delivery_text": entry6,
  "read_guidance": entry7,
  "read_site_notes": entry8,
  "reformat_into_template": entry9,
  "reformat_into_template_download": entry10,
  "save_site_notes": entry11,
  "search": entry12,
  "search_across_matters": entry13,
  "search_case_law": entry14,
  "search_guidance": entry15,
  "search_legislation": entry16,
  "verify_quote": entry17,
} as const;
