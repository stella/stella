import entry0 from "./create_organization";
import entry1 from "./list_case_law_courts";
import entry2 from "./lookup_court_proceeding";
import entry3 from "./read_guidance";
import entry4 from "./read_site_notes";
import entry5 from "./reformat_into_template";
import entry6 from "./save_site_notes";
import entry7 from "./search";
import entry8 from "./search_across_matters";
import entry9 from "./search_case_law";
import entry10 from "./search_guidance";
import entry11 from "./search_legislation";
import entry12 from "./verify_quote";

export default {
  "create_organization": entry0,
  "list_case_law_courts": entry1,
  "lookup_court_proceeding": entry2,
  "read_guidance": entry3,
  "read_site_notes": entry4,
  "reformat_into_template": entry5,
  "save_site_notes": entry6,
  "search": entry7,
  "search_across_matters": entry8,
  "search_case_law": entry9,
  "search_guidance": entry10,
  "search_legislation": entry11,
  "verify_quote": entry12,
} as const;
