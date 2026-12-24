SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint
-- Promote only after the release permitting these columns runs in every public
-- reader. The view authorizes one kind of attached record, a court's own legal
-- sentences, while both the decision's source and theirs allow redistribution;
-- the reader receives no access to the attachment table or its metadata.
CREATE VIEW "case_law_court_sentences" WITH (security_barrier = true) AS
SELECT host.id AS host_decision_id,
    attachment.source_id,
    attachment.source_document_id,
    attachment.source_url,
    attachment.observed_at AS retrieved_at,
    attachment.metadata -> 'legalSentences' AS sentences,
    attachment.metadata -> 'keywords' -> 'values' AS keywords
  FROM case_law_held_decision_attachments AS attachment
  JOIN case_law_decisions AS host
    ON host.id = attachment.host_decision_id
  JOIN case_law_sources AS host_source ON host_source.id = host.source_id
  JOIN case_law_sources AS sentence_source ON sentence_source.id = attachment.source_id
  WHERE attachment.host_withdrawn_at IS NULL
    AND attachment.match_evidence ->> 'status' = 'matched'
    AND sentence_source.adapter_key IN ('sk-nss-sentences')
    AND (host.redacted_at IS NULL AND jsonb_extract_path_text(host.metadata, '_stellaPartialObservation', 'isListingOnly') is distinct from 'true')
    AND (
  host_source.descriptor IS NULL
  OR (host_source.descriptor ->> 'allowsRedistribution') = 'true'
)
    AND (
  sentence_source.descriptor IS NULL
  OR (sentence_source.descriptor ->> 'allowsRedistribution') = 'true'
)
  UNION ALL
  SELECT host.id AS host_decision_id,
    attachment.source_id,
    attachment.source_document_id,
    attachment.source_url,
    attachment.observed_at AS retrieved_at,
    attachment.metadata -> 'legalSentences' AS sentences,
    attachment.metadata -> 'keywords' -> 'values' AS keywords
  FROM case_law_held_decision_attachments AS attachment
  JOIN case_law_decision_aliases AS alias
    ON alias.retired_decision_id = attachment.host_decision_id
  JOIN case_law_decisions AS host
    ON host.id = alias.canonical_decision_id
  JOIN case_law_sources AS host_source ON host_source.id = host.source_id
  JOIN case_law_sources AS sentence_source ON sentence_source.id = attachment.source_id
  WHERE attachment.host_withdrawn_at IS NULL
    AND attachment.match_evidence ->> 'status' = 'matched'
    AND sentence_source.adapter_key IN ('sk-nss-sentences')
    AND (host.redacted_at IS NULL AND jsonb_extract_path_text(host.metadata, '_stellaPartialObservation', 'isListingOnly') is distinct from 'true')
    AND (
  host_source.descriptor IS NULL
  OR (host_source.descriptor ->> 'allowsRedistribution') = 'true'
)
    AND (
  sentence_source.descriptor IS NULL
  OR (sentence_source.descriptor ->> 'allowsRedistribution') = 'true'
);--> statement-breakpoint
GRANT SELECT (host_decision_id, source_id, source_document_id, source_url,
  retrieved_at, sentences, keywords)
  ON case_law_court_sentences TO stella_public_law_reader;
