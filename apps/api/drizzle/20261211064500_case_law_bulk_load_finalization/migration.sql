-- requires: 20261210220407_case_law_bulk_load_ledger
SET lock_timeout = '1s';
SET statement_timeout = '30s';

ALTER TABLE case_law_bulk_load_shards ADD COLUMN finalization jsonb;
