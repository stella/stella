-- requires: 20261211212201_database_load_indicators_vacuum_age
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Read sessions pace themselves on the load indicators, so the sample reader
-- may run the function. It returns aggregates only and adds no table access.
GRANT EXECUTE ON FUNCTION public.stella_database_load_indicators(regclass) TO stella_corpus_sample_reader;
