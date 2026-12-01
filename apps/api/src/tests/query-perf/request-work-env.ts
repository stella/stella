// The request work harness measures the search production serves: the corpus
// index. `setup-env.ts` clears the provider for every other suite, so this
// preload, which runs after it and before any module reads the environment,
// selects it again. The engine itself is replaced in-process
// (`request-work-engine.ts`); its endpoint is never contacted.
process.env["LEGAL_SEARCH_PROVIDER"] = "corpus-index";
