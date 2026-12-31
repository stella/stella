SET lock_timeout = '2s';
SET statement_timeout = '5min';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.entity_feature_gate_graph() RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $graph$ SELECT $metadata${"entities":{"tableName":"entities","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'list_item_type', p.\"list_item_type\", 'entity_feature_gate', p.\"entity_feature_gate\")","refs":[],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":0},"anonymization_allowlist_entries":{"tableName":"anonymization_allowlist_entries","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":false,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":1},"entity_versions":{"tableName":"entity_versions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":2},"cell_metadata":{"tableName":"cell_metadata","primaryKey":["entity_version_id","property_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_version_id', p.\"entity_version_id\", 'property_id', p.\"property_id\")","refs":[{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":3},"comments":{"tableName":"comments","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":4},"comment_mentions":{"tableName":"comment_mentions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'comment_id', p.\"comment_id\")","refs":[{"column":"comment_id","parent":"comments","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":5},"correspondence":{"tableName":"correspondence","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'source_entity_id', p.\"source_entity_id\")","refs":[{"column":"source_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":6},"correspondence_attachments":{"tableName":"correspondence_attachments","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'correspondence_id', p.\"correspondence_id\", 'entity_id', p.\"entity_id\")","refs":[{"column":"correspondence_id","parent":"correspondence","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true},{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":7},"correspondence_coverings":{"tableName":"correspondence_coverings","primaryKey":["covering_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'covering_id', p.\"covering_id\", 'original_id', p.\"original_id\")","refs":[{"column":"covering_id","parent":"correspondence","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true},{"column":"original_id","parent":"correspondence","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":8},"correspondence_filers":{"tableName":"correspondence_filers","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'correspondence_id', p.\"correspondence_id\")","refs":[{"column":"correspondence_id","parent":"correspondence","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":9},"correspondence_sources":{"tableName":"correspondence_sources","primaryKey":["workspace_id","entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'correspondence_id', p.\"correspondence_id\", 'entity_id', p.\"entity_id\")","refs":[{"column":"correspondence_id","parent":"correspondence","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true},{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":10},"desktop_edit_sessions":{"tableName":"desktop_edit_sessions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'base_version_id', p.\"base_version_id\", 'finalized_version_id', p.\"finalized_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"base_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"finalized_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":11},"desktop_edit_handoffs":{"tableName":"desktop_edit_handoffs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'desktop_session_id', p.\"desktop_session_id\", 'entity_id', p.\"entity_id\")","refs":[{"column":"desktop_session_id","parent":"desktop_edit_sessions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":12},"document_citations":{"tableName":"document_citations","primaryKey":["entity_version_id","ordinal"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'ordinal', p.\"ordinal\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":13},"document_comment_mentions":{"tableName":"document_comment_mentions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":14},"document_naming_runs":{"tableName":"document_naming_runs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":15},"fields":{"tableName":"fields","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":16},"document_processing_runs":{"tableName":"document_processing_runs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'field_id', p.\"field_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":17},"document_review_parties":{"tableName":"document_review_parties","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":18},"document_review_reference_passages":{"tableName":"document_review_reference_passages","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":19},"document_translation_runs":{"tableName":"document_translation_runs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":20},"document_translation_units":{"tableName":"document_translation_units","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'run_id', p.\"run_id\")","refs":[{"column":"run_id","parent":"document_translation_runs","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":21},"document_understanding_records":{"tableName":"document_understanding_records","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'field_id', p.\"field_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":22},"docx_suggestions":{"tableName":"docx_suggestions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'edit_session_id', p.\"edit_session_id\", 'entity_id', p.\"entity_id\")","refs":[{"column":"edit_session_id","parent":"desktop_edit_sessions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":23},"entity_links":{"tableName":"entity_links","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'source_entity_id', p.\"source_entity_id\", 'target_entity_id', p.\"target_entity_id\")","refs":[{"column":"source_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"target_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":24},"entity_version_ai_summaries":{"tableName":"entity_version_ai_summaries","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":25},"entity_version_minhash_bands":{"tableName":"entity_version_minhash_bands","primaryKey":["entity_version_id","band_key"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'band_key', p.\"band_key\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":26},"entity_version_minhash_signatures":{"tableName":"entity_version_minhash_signatures","primaryKey":["entity_version_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":27},"extracted_content":{"tableName":"extracted_content","primaryKey":["entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'source_entity_version_id', p.\"source_entity_version_id\", 'source_field_id', p.\"source_field_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"source_field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":28},"file_chat_threads":{"tableName":"file_chat_threads","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'field_id', p.\"field_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":29},"flow_run_steps":{"tableName":"flow_run_steps","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'review_task_entity_id', p.\"review_task_entity_id\")","refs":[{"column":"review_task_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":30},"folio_collab_rooms":{"tableName":"folio_collab_rooms","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'base_version_id', p.\"base_version_id\", 'source_version_id', p.\"source_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"base_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":31},"folio_collab_contributions":{"tableName":"folio_collab_contributions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'since_version_id', p.\"since_version_id\", 'room_id', p.\"room_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"since_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"room_id","parent":"folio_collab_rooms","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":32},"folio_collab_publications":{"tableName":"folio_collab_publications","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'room_id', p.\"room_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"room_id","parent":"folio_collab_rooms","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":33},"folio_collab_room_records":{"tableName":"folio_collab_room_records","primaryKey":["room_id","seq"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'room_id', p.\"room_id\", 'seq', p.\"seq\")","refs":[{"column":"room_id","parent":"folio_collab_rooms","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":34},"folio_collab_room_tokens":{"tableName":"folio_collab_room_tokens","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'room_id', p.\"room_id\")","refs":[{"column":"room_id","parent":"folio_collab_rooms","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":35},"inbox_item_marks":{"tableName":"inbox_item_marks","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":false,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":36},"justifications":{"tableName":"justifications","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'field_id', p.\"field_id\")","refs":[{"column":"field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":37},"legal_list_verification_runs":{"tableName":"legal_list_verification_runs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":38},"legal_list_claims":{"tableName":"legal_list_claims","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'run_id', p.\"run_id\")","refs":[{"column":"run_id","parent":"legal_list_verification_runs","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":true,"order":39},"legal_list_item_sources":{"tableName":"legal_list_item_sources","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'item_entity_id', p.\"item_entity_id\", 'source_entity_id', p.\"source_entity_id\", 'source_entity_version_id', p.\"source_entity_version_id\")","refs":[{"column":"item_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":40},"legal_graph_edges":{"tableName":"legal_graph_edges","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'from_entity_id', p.\"from_entity_id\", 'to_entity_id', p.\"to_entity_id\", 'from_claim_id', p.\"from_claim_id\", 'source_id', p.\"source_id\")","refs":[{"column":"from_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"to_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"from_claim_id","parent":"legal_list_claims","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_id","parent":"legal_list_item_sources","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":true,"order":41},"legal_list_claim_carry_outcomes":{"tableName":"legal_list_claim_carry_outcomes","primaryKey":["run_id","source_claim_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'source_claim_id', p.\"source_claim_id\", 'target_claim_id', p.\"target_claim_id\", 'run_id', p.\"run_id\")","refs":[{"column":"source_claim_id","parent":"legal_list_claims","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"target_claim_id","parent":"legal_list_claims","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"run_id","parent":"legal_list_verification_runs","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":true,"order":42},"legal_list_claim_review_events":{"tableName":"legal_list_claim_review_events","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'claim_id', p.\"claim_id\")","refs":[{"column":"claim_id","parent":"legal_list_claims","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":true,"order":43},"legal_list_fact_details":{"tableName":"legal_list_fact_details","primaryKey":["item_entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'item_entity_id', p.\"item_entity_id\")","refs":[{"column":"item_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":44},"legal_list_generation_candidates":{"tableName":"legal_list_generation_candidates","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'accepted_entity_id', p.\"accepted_entity_id\")","refs":[{"column":"accepted_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":45},"legal_list_generation_candidate_sources":{"tableName":"legal_list_generation_candidate_sources","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'source_entity_id', p.\"source_entity_id\", 'source_entity_version_id', p.\"source_entity_version_id\", 'candidate_id', p.\"candidate_id\")","refs":[{"column":"source_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"candidate_id","parent":"legal_list_generation_candidates","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":46},"legal_list_generation_sources":{"tableName":"legal_list_generation_sources","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'source_entity_id', p.\"source_entity_id\", 'source_entity_version_id', p.\"source_entity_version_id\")","refs":[{"column":"source_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"source_entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":47},"legal_list_item_comments":{"tableName":"legal_list_item_comments","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'item_entity_id', p.\"item_entity_id\")","refs":[{"column":"item_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":48},"legal_list_item_reviews":{"tableName":"legal_list_item_reviews","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'item_entity_id', p.\"item_entity_id\")","refs":[{"column":"item_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":49},"legal_list_item_source_decisions":{"tableName":"legal_list_item_source_decisions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'source_id', p.\"source_id\")","refs":[{"column":"source_id","parent":"legal_list_item_sources","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":50},"legal_list_items":{"tableName":"legal_list_items","primaryKey":["entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":51},"legal_list_source_documents":{"tableName":"legal_list_source_documents","primaryKey":["list_id","document_entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'document_entity_id', p.\"document_entity_id\", 'list_id', p.\"list_id\")","refs":[{"column":"document_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":52},"legal_list_verification_blocks":{"tableName":"legal_list_verification_blocks","primaryKey":["run_id","ordinal"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'run_id', p.\"run_id\", 'ordinal', p.\"ordinal\")","refs":[{"column":"run_id","parent":"legal_list_verification_runs","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":true,"order":53},"legal_list_verification_read_receipts":{"tableName":"legal_list_verification_read_receipts","primaryKey":["organization_id","workspace_id","run_id","user_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'run_id', p.\"run_id\", 'user_id', p.\"user_id\")","refs":[{"column":"run_id","parent":"legal_list_verification_runs","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":true}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":54},"notification_mutes":{"tableName":"notification_mutes","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'task_id', p.\"task_id\")","refs":[{"column":"task_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":55},"notifications":{"tableName":"notifications","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'comment_id', p.\"comment_id\")","refs":[{"column":"comment_id","parent":"comments","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":false,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":56},"office_file_evidence":{"tableName":"office_file_evidence","primaryKey":["organization_id","workspace_id","entity_version_id","field_id","source_file_id","source_sha256_hex","parser_version"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'field_id', p.\"field_id\", 'source_file_id', p.\"source_file_id\", 'source_sha256_hex', p.\"source_sha256_hex\", 'parser_version', p.\"parser_version\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":57},"pdf_hidden_text_checks":{"tableName":"pdf_hidden_text_checks","primaryKey":["entity_version_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":58},"pdf_signing_sessions":{"tableName":"pdf_signing_sessions","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'base_version_id', p.\"base_version_id\", 'finalized_version_id', p.\"finalized_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"base_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"finalized_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":59},"recording_transcription_runs":{"tableName":"recording_transcription_runs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":60},"report_exports":{"tableName":"report_exports","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'result_entity_id', p.\"result_entity_id\", 'result_field_id', p.\"result_field_id\")","refs":[{"column":"result_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"result_field_id","parent":"fields","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":61},"search_document_preview_passages":{"tableName":"search_document_preview_passages","primaryKey":["entity_id","generation","ordinal"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'generation', p.\"generation\", 'ordinal', p.\"ordinal\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":62},"search_documents":{"tableName":"search_documents","primaryKey":["entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":63},"sharepoint_file_links":{"tableName":"sharepoint_file_links","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\", 'synced_version_id', p.\"synced_version_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"synced_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":false,"order":64},"sharepoint_push_attempts":{"tableName":"sharepoint_push_attempts","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'entity_id', p.\"entity_id\", 'entity_version_id', p.\"entity_version_id\", 'link_id', p.\"link_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"entity_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"link_id","parent":"sharepoint_file_links","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":true,"order":65},"sharepoint_sync_conflicts":{"tableName":"sharepoint_sync_conflicts","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_feature_organization_ids', p.\"entity_feature_organization_ids\", 'entity_id', p.\"entity_id\", 'local_version_id', p.\"local_version_id\", 'remote_version_id', p.\"remote_version_id\", 'link_id', p.\"link_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false},{"column":"local_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"remote_version_id","parent":"entity_versions","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false},{"column":"link_id","parent":"sharepoint_file_links","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":true,"needsOrganization":true,"order":66},"sharepoint_write_runs":{"tableName":"sharepoint_write_runs","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'organization_id', p.\"organization_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":true,"needsWorkspace":false,"needsOrganization":false,"order":67},"task_assignees":{"tableName":"task_assignees","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_feature_workspace_ids', p.\"entity_feature_workspace_ids\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":false,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":true,"needsOrganization":false,"order":68},"work_obligation_events":{"tableName":"work_obligation_events","primaryKey":["id"],"projection":"jsonb_build_object('id', p.\"id\", 'workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'obligation_entity_id', p.\"obligation_entity_id\")","refs":[{"column":"obligation_entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":69},"work_obligations":{"tableName":"work_obligations","primaryKey":["entity_id"],"projection":"jsonb_build_object('workspace_id', p.\"workspace_id\", 'entity_feature_gate', p.\"entity_feature_gate\", 'entity_id', p.\"entity_id\")","refs":[{"column":"entity_id","parent":"entities","hasForeignKey":true,"sameWorkspace":true,"sameOrganization":false}],"ownWorkspace":true,"ownOrganization":false,"needsWorkspace":false,"needsOrganization":false,"order":70}}$metadata$::jsonb $graph$;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO stella_entity_gate;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET TRUE;
--> statement-breakpoint
SET LOCAL ROLE stella_entity_gate;
--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - a gate routine generated from the schema's gate graph, replaced in place as its owner, the gate role, which is neither superuser nor BYPASSRLS; search_path is pinned to pg_catalog, then pg_temp
CREATE OR REPLACE FUNCTION public.entity_feature_gate_propagate()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = on
SET plan_cache_mode = force_generic_plan SET jit = off AS $function$
DECLARE
  changed_ids uuid[];
  changed_workspace_ids uuid[];
  matching_children text[];
  child_name text;
BEGIN
  -- Generated by apps/api/scripts/generate-entity-feature-gate-propagation.ts.
  -- Generic plans cache statement shapes; relational membership permits hash
  -- semijoins for large ID batches instead of linear array tests per child.
  -- Cache descendant probes and writes; transition rows supply only IDs and
  -- gate inputs. Keep orphan repair and the parent SHARE-lock protocol intact.
  IF TG_TABLE_NAME = 'entities' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."list_item_type", o."workspace_id") IS DISTINCT FROM ROW(n."id", n."list_item_type", n."workspace_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'anonymization_allowlist_entries'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."anonymization_allowlist_entries" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'comments'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."comments" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'correspondence'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence" c WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'correspondence_attachments'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence_attachments" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'correspondence_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence_sources" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'desktop_edit_handoffs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."desktop_edit_handoffs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'desktop_edit_sessions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."desktop_edit_sessions" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_citations'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_citations" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_comment_mentions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_comment_mentions" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_naming_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_naming_runs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_processing_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_processing_runs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_review_parties'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_review_parties" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_review_reference_passages'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_review_reference_passages" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_translation_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_translation_runs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'document_understanding_records'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_understanding_records" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'docx_suggestions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."docx_suggestions" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'entity_links'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_links" c WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids))) OR (c."target_entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'entity_version_ai_summaries'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_version_ai_summaries" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'entity_version_minhash_bands'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_version_minhash_bands" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'entity_version_minhash_signatures'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_version_minhash_signatures" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'entity_versions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_versions" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'extracted_content'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."extracted_content" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'file_chat_threads'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."file_chat_threads" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'flow_run_steps'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."flow_run_steps" c WHERE (c."review_task_entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'folio_collab_contributions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_contributions" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_publications'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_publications" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_rooms'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_rooms" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'inbox_item_marks'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."inbox_item_marks" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_graph_edges'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_graph_edges" c WHERE (c."from_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."to_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_fact_details'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_fact_details" c WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_generation_candidate_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_generation_candidate_sources" c WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_generation_candidates'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_generation_candidates" c WHERE (c."accepted_entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'legal_list_generation_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_generation_sources" c WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_item_comments'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_item_comments" c WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_item_reviews'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_item_reviews" c WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_item_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_item_sources" c WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_items'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_items" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_source_documents'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_source_documents" c WHERE (c."document_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_verification_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_verification_runs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'notification_mutes'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."notification_mutes" c WHERE (c."task_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'office_file_evidence'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."office_file_evidence" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'pdf_hidden_text_checks'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."pdf_hidden_text_checks" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'pdf_signing_sessions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."pdf_signing_sessions" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'recording_transcription_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."recording_transcription_runs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'report_exports'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."report_exports" c WHERE (c."result_entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'search_document_preview_passages'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."search_document_preview_passages" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'search_documents'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."search_documents" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'sharepoint_file_links'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_file_links" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'sharepoint_push_attempts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_push_attempts" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'sharepoint_sync_conflicts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_sync_conflicts" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'sharepoint_write_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_write_runs" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'task_assignees'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."task_assignees" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'work_obligation_events'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."work_obligation_events" c WHERE (c."obligation_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'work_obligations'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."work_obligations" c WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'anonymization_allowlist_entries' THEN
          UPDATE public."anonymization_allowlist_entries" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'comments' THEN
          UPDATE public."comments" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'correspondence' THEN
          UPDATE public."correspondence" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'correspondence_attachments' THEN
          UPDATE public."correspondence_attachments" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'correspondence_sources' THEN
          UPDATE public."correspondence_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'desktop_edit_handoffs' THEN
          UPDATE public."desktop_edit_handoffs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'desktop_edit_sessions' THEN
          UPDATE public."desktop_edit_sessions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_citations' THEN
          UPDATE public."document_citations" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_comment_mentions' THEN
          UPDATE public."document_comment_mentions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_naming_runs' THEN
          UPDATE public."document_naming_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_processing_runs' THEN
          UPDATE public."document_processing_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_review_parties' THEN
          UPDATE public."document_review_parties" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_review_reference_passages' THEN
          UPDATE public."document_review_reference_passages" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_translation_runs' THEN
          UPDATE public."document_translation_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'document_understanding_records' THEN
          UPDATE public."document_understanding_records" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'docx_suggestions' THEN
          UPDATE public."docx_suggestions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'entity_links' THEN
          UPDATE public."entity_links" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids))) OR (c."target_entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'entity_version_ai_summaries' THEN
          UPDATE public."entity_version_ai_summaries" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'entity_version_minhash_bands' THEN
          UPDATE public."entity_version_minhash_bands" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'entity_version_minhash_signatures' THEN
          UPDATE public."entity_version_minhash_signatures" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'entity_versions' THEN
          UPDATE public."entity_versions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'extracted_content' THEN
          UPDATE public."extracted_content" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'file_chat_threads' THEN
          UPDATE public."file_chat_threads" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'flow_run_steps' THEN
          UPDATE public."flow_run_steps" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."review_task_entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'folio_collab_contributions' THEN
          UPDATE public."folio_collab_contributions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_publications' THEN
          UPDATE public."folio_collab_publications" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_rooms' THEN
          UPDATE public."folio_collab_rooms" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'inbox_item_marks' THEN
          UPDATE public."inbox_item_marks" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_graph_edges' THEN
          UPDATE public."legal_graph_edges" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."from_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."to_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_fact_details' THEN
          UPDATE public."legal_list_fact_details" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_generation_candidate_sources' THEN
          UPDATE public."legal_list_generation_candidate_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_generation_candidates' THEN
          UPDATE public."legal_list_generation_candidates" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."accepted_entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'legal_list_generation_sources' THEN
          UPDATE public."legal_list_generation_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_item_comments' THEN
          UPDATE public."legal_list_item_comments" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_item_reviews' THEN
          UPDATE public."legal_list_item_reviews" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_item_sources' THEN
          UPDATE public."legal_list_item_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."item_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."source_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_items' THEN
          UPDATE public."legal_list_items" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_source_documents' THEN
          UPDATE public."legal_list_source_documents" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."document_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_verification_runs' THEN
          UPDATE public."legal_list_verification_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'notification_mutes' THEN
          UPDATE public."notification_mutes" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."task_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'office_file_evidence' THEN
          UPDATE public."office_file_evidence" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'pdf_hidden_text_checks' THEN
          UPDATE public."pdf_hidden_text_checks" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'pdf_signing_sessions' THEN
          UPDATE public."pdf_signing_sessions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'recording_transcription_runs' THEN
          UPDATE public."recording_transcription_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'report_exports' THEN
          UPDATE public."report_exports" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."result_entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'search_document_preview_passages' THEN
          UPDATE public."search_document_preview_passages" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'search_documents' THEN
          UPDATE public."search_documents" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'sharepoint_file_links' THEN
          UPDATE public."sharepoint_file_links" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'sharepoint_push_attempts' THEN
          UPDATE public."sharepoint_push_attempts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'sharepoint_sync_conflicts' THEN
          UPDATE public."sharepoint_sync_conflicts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'sharepoint_write_runs' THEN
          UPDATE public."sharepoint_write_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'task_assignees' THEN
          UPDATE public."task_assignees" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'work_obligation_events' THEN
          UPDATE public."work_obligation_events" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."obligation_entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'work_obligations' THEN
          UPDATE public."work_obligations" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'entity_versions' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'cell_metadata'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."cell_metadata" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'desktop_edit_sessions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."desktop_edit_sessions" c WHERE (c."base_version_id" IN (SELECT unnest(changed_ids))) OR (c."finalized_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'document_citations'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_citations" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_naming_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_naming_runs" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_processing_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_processing_runs" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'document_review_parties'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_review_parties" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'document_understanding_records'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_understanding_records" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'entity_version_ai_summaries'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_version_ai_summaries" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'entity_version_minhash_bands'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_version_minhash_bands" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'entity_version_minhash_signatures'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."entity_version_minhash_signatures" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'extracted_content'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."extracted_content" c WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'fields'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."fields" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'folio_collab_contributions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_contributions" c WHERE (c."since_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_publications'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_publications" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_rooms'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_rooms" c WHERE (c."base_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."source_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_generation_candidate_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_generation_candidate_sources" c WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_generation_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_generation_sources" c WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_item_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_item_sources" c WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'office_file_evidence'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."office_file_evidence" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'pdf_hidden_text_checks'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."pdf_hidden_text_checks" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'pdf_signing_sessions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."pdf_signing_sessions" c WHERE (c."base_version_id" IN (SELECT unnest(changed_ids))) OR (c."finalized_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'recording_transcription_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."recording_transcription_runs" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'sharepoint_file_links'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_file_links" c WHERE (c."synced_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'sharepoint_push_attempts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_push_attempts" c WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'sharepoint_sync_conflicts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_sync_conflicts" c WHERE (c."local_version_id" IN (SELECT unnest(changed_ids))) OR (c."remote_version_id" IN (SELECT unnest(changed_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'cell_metadata' THEN
          UPDATE public."cell_metadata" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'desktop_edit_sessions' THEN
          UPDATE public."desktop_edit_sessions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."base_version_id" IN (SELECT unnest(changed_ids))) OR (c."finalized_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'document_citations' THEN
          UPDATE public."document_citations" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_naming_runs' THEN
          UPDATE public."document_naming_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_processing_runs' THEN
          UPDATE public."document_processing_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'document_review_parties' THEN
          UPDATE public."document_review_parties" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'document_understanding_records' THEN
          UPDATE public."document_understanding_records" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'entity_version_ai_summaries' THEN
          UPDATE public."entity_version_ai_summaries" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'entity_version_minhash_bands' THEN
          UPDATE public."entity_version_minhash_bands" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'entity_version_minhash_signatures' THEN
          UPDATE public."entity_version_minhash_signatures" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'extracted_content' THEN
          UPDATE public."extracted_content" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'fields' THEN
          UPDATE public."fields" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'folio_collab_contributions' THEN
          UPDATE public."folio_collab_contributions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."since_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_publications' THEN
          UPDATE public."folio_collab_publications" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_rooms' THEN
          UPDATE public."folio_collab_rooms" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."base_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."source_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_generation_candidate_sources' THEN
          UPDATE public."legal_list_generation_candidate_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_generation_sources' THEN
          UPDATE public."legal_list_generation_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_item_sources' THEN
          UPDATE public."legal_list_item_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'office_file_evidence' THEN
          UPDATE public."office_file_evidence" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'pdf_hidden_text_checks' THEN
          UPDATE public."pdf_hidden_text_checks" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'pdf_signing_sessions' THEN
          UPDATE public."pdf_signing_sessions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."base_version_id" IN (SELECT unnest(changed_ids))) OR (c."finalized_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'recording_transcription_runs' THEN
          UPDATE public."recording_transcription_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'sharepoint_file_links' THEN
          UPDATE public."sharepoint_file_links" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."synced_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'sharepoint_push_attempts' THEN
          UPDATE public."sharepoint_push_attempts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."entity_version_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'sharepoint_sync_conflicts' THEN
          UPDATE public."sharepoint_sync_conflicts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."local_version_id" IN (SELECT unnest(changed_ids))) OR (c."remote_version_id" IN (SELECT unnest(changed_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'comments' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'comment_mentions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."comment_mentions" c WHERE (c."comment_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'notifications'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."notifications" c WHERE (c."comment_id" IN (SELECT unnest(changed_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'comment_mentions' THEN
          UPDATE public."comment_mentions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."comment_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'notifications' THEN
          UPDATE public."notifications" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."comment_id" IN (SELECT unnest(changed_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'correspondence' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."organization_id") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."organization_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'correspondence_attachments'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence_attachments" c WHERE (c."correspondence_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'correspondence_coverings'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence_coverings" c WHERE (c."covering_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."original_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'correspondence_filers'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence_filers" c WHERE (c."correspondence_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'correspondence_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."correspondence_sources" c WHERE (c."correspondence_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'correspondence_attachments' THEN
          UPDATE public."correspondence_attachments" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."correspondence_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'correspondence_coverings' THEN
          UPDATE public."correspondence_coverings" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."covering_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."original_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'correspondence_filers' THEN
          UPDATE public."correspondence_filers" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."correspondence_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'correspondence_sources' THEN
          UPDATE public."correspondence_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."correspondence_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'desktop_edit_sessions' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."entity_feature_workspace_ids") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."entity_feature_workspace_ids"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'desktop_edit_handoffs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."desktop_edit_handoffs" c WHERE (c."desktop_session_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'docx_suggestions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."docx_suggestions" c WHERE (c."edit_session_id" IN (SELECT unnest(changed_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'desktop_edit_handoffs' THEN
          UPDATE public."desktop_edit_handoffs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."desktop_session_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'docx_suggestions' THEN
          UPDATE public."docx_suggestions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."edit_session_id" IN (SELECT unnest(changed_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'fields' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."entity_feature_workspace_ids") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."entity_feature_workspace_ids"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'document_processing_runs'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_processing_runs" c WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'document_understanding_records'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_understanding_records" c WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'extracted_content'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."extracted_content" c WHERE (c."source_field_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'file_chat_threads'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."file_chat_threads" c WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'justifications'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."justifications" c WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'office_file_evidence'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."office_file_evidence" c WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'report_exports'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."report_exports" c WHERE (c."result_field_id" IN (SELECT unnest(changed_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'document_processing_runs' THEN
          UPDATE public."document_processing_runs" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'document_understanding_records' THEN
          UPDATE public."document_understanding_records" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'extracted_content' THEN
          UPDATE public."extracted_content" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_field_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'file_chat_threads' THEN
          UPDATE public."file_chat_threads" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'justifications' THEN
          UPDATE public."justifications" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'office_file_evidence' THEN
          UPDATE public."office_file_evidence" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."field_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'report_exports' THEN
          UPDATE public."report_exports" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."result_field_id" IN (SELECT unnest(changed_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'document_translation_runs' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."organization_id", o."entity_feature_workspace_ids") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."organization_id", n."entity_feature_workspace_ids"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'document_translation_units'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."document_translation_units" c WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'document_translation_units' THEN
          UPDATE public."document_translation_units" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'folio_collab_rooms' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'folio_collab_contributions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_contributions" c WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_publications'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_publications" c WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_room_records'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_room_records" c WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'folio_collab_room_tokens'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."folio_collab_room_tokens" c WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'folio_collab_contributions' THEN
          UPDATE public."folio_collab_contributions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_publications' THEN
          UPDATE public."folio_collab_publications" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_room_records' THEN
          UPDATE public."folio_collab_room_records" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'folio_collab_room_tokens' THEN
          UPDATE public."folio_collab_room_tokens" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."room_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'legal_list_verification_runs' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."organization_id") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."organization_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'legal_list_claim_carry_outcomes'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_claim_carry_outcomes" c WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_claims'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_claims" c WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_verification_blocks'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_verification_blocks" c WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_verification_read_receipts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_verification_read_receipts" c WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'legal_list_claim_carry_outcomes' THEN
          UPDATE public."legal_list_claim_carry_outcomes" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_claims' THEN
          UPDATE public."legal_list_claims" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_verification_blocks' THEN
          UPDATE public."legal_list_verification_blocks" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_verification_read_receipts' THEN
          UPDATE public."legal_list_verification_read_receipts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."run_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'legal_list_claims' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."entity_feature_organization_ids") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."entity_feature_organization_ids"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'legal_graph_edges'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_graph_edges" c WHERE (c."from_claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_claim_carry_outcomes'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_claim_carry_outcomes" c WHERE (c."source_claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."target_claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))
        UNION ALL
        SELECT 'legal_list_claim_review_events'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_claim_review_events" c WHERE (c."claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'legal_graph_edges' THEN
          UPDATE public."legal_graph_edges" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."from_claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_claim_carry_outcomes' THEN
          UPDATE public."legal_list_claim_carry_outcomes" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))) OR (c."target_claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSIF child_name = 'legal_list_claim_review_events' THEN
          UPDATE public."legal_list_claim_review_events" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."claim_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'legal_list_item_sources' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'legal_graph_edges'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_graph_edges" c WHERE (c."source_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'legal_list_item_source_decisions'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_item_source_decisions" c WHERE (c."source_id" IN (SELECT unnest(changed_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'legal_graph_edges' THEN
          UPDATE public."legal_graph_edges" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'legal_list_item_source_decisions' THEN
          UPDATE public."legal_list_item_source_decisions" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."source_id" IN (SELECT unnest(changed_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'legal_list_generation_candidates' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."entity_feature_workspace_ids") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."entity_feature_workspace_ids"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'legal_list_generation_candidate_sources'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."legal_list_generation_candidate_sources" c WHERE (c."candidate_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'legal_list_generation_candidate_sources' THEN
          UPDATE public."legal_list_generation_candidate_sources" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."candidate_id" IN (SELECT unnest(changed_ids)) AND c.workspace_id IN (SELECT unnest(changed_workspace_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'sharepoint_file_links' THEN
    IF TG_OP = 'UPDATE' THEN
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id, n.id AS new_id
        FROM entity_feature_old_rows o FULL JOIN entity_feature_new_rows n USING (id)
        WHERE ROW(o."id", o."entity_feature_gate", o."workspace_id", o."organization_id", o."entity_feature_workspace_ids") IS DISTINCT FROM ROW(n."id", n."entity_feature_gate", n."workspace_id", n."organization_id", n."entity_feature_workspace_ids"))
      SELECT ARRAY(SELECT old_id FROM changed WHERE old_id IS NOT NULL
          UNION SELECT new_id FROM changed WHERE new_id IS NOT NULL),
        ARRAY(SELECT o.workspace_id FROM entity_feature_old_rows o
          UNION SELECT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    ELSIF TG_OP = 'DELETE' THEN
      SELECT ARRAY(SELECT id FROM entity_feature_old_rows),
        ARRAY(SELECT DISTINCT o.workspace_id FROM entity_feature_old_rows o)
        INTO changed_ids, changed_workspace_ids;
    ELSE
      SELECT ARRAY(SELECT id FROM entity_feature_new_rows),
        ARRAY(SELECT DISTINCT n.workspace_id FROM entity_feature_new_rows n)
        INTO changed_ids, changed_workspace_ids;
    END IF;
    IF cardinality(changed_ids) = 0 THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Entity feature propagation requires a current snapshot'
        USING ERRCODE = '40001';
    END IF;
    SELECT ARRAY(SELECT candidates.child_name FROM (
        SELECT 'sharepoint_push_attempts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_push_attempts" c WHERE (c."link_id" IN (SELECT unnest(changed_ids))))
        UNION ALL
        SELECT 'sharepoint_sync_conflicts'::text AS child_name WHERE EXISTS (
          SELECT 1 FROM public."sharepoint_sync_conflicts" c WHERE (c."link_id" IN (SELECT unnest(changed_ids))))) candidates ORDER BY candidates.child_name)
      INTO matching_children;
    FOREACH child_name IN ARRAY matching_children LOOP
      IF child_name = 'sharepoint_push_attempts' THEN
          UPDATE public."sharepoint_push_attempts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."link_id" IN (SELECT unnest(changed_ids)));
      ELSIF child_name = 'sharepoint_sync_conflicts' THEN
          UPDATE public."sharepoint_sync_conflicts" c SET entity_feature_gate = c.entity_feature_gate
            WHERE (c."link_id" IN (SELECT unnest(changed_ids)));
      ELSE
        RAISE EXCEPTION 'Unknown entity feature child %', child_name USING ERRCODE = 'XX000';
      END IF;
    END LOOP;
    RETURN NULL;
  END IF;
  RETURN NULL;
END
$function$;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET FALSE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM stella_entity_gate;
--> statement-breakpoint
DO $check$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.correspondence_coverings'::regclass AND conname = 'entity_feature_gate_states_check') THEN ALTER TABLE public."correspondence_coverings" ADD CONSTRAINT entity_feature_gate_states_check CHECK (entity_feature_gate IN ('pending', 'open', 'legal-lists', 'missing')) NOT VALID; END IF; END $check$;
--> statement-breakpoint
DO $check$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.correspondence_coverings'::regclass AND conname = 'entity_feature_gate_ready_check') THEN ALTER TABLE public."correspondence_coverings" ADD CONSTRAINT entity_feature_gate_ready_check CHECK (entity_feature_gate <> 'pending') NOT VALID; END IF; END $check$;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET TRUE;
--> statement-breakpoint
SET LOCAL ROLE stella_entity_gate;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.entity_feature_gate_write(), public.entity_feature_gate_propagate(), public.entity_feature_gate_repair_missing() TO SESSION_USER;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET FALSE;
--> statement-breakpoint
CREATE TRIGGER entity_feature_gate_write BEFORE INSERT OR UPDATE OF "workspace_id", "organization_id", "entity_feature_gate", "covering_id", "original_id" ON public."correspondence_coverings" FOR EACH ROW EXECUTE FUNCTION public.entity_feature_gate_write();
--> statement-breakpoint
CREATE TRIGGER entity_feature_gate_repair_missing AFTER INSERT OR UPDATE OF "workspace_id", "organization_id", "entity_feature_gate", "covering_id", "original_id" ON public."correspondence_coverings" FOR EACH ROW WHEN (NEW.entity_feature_gate = 'missing') EXECUTE FUNCTION public.entity_feature_gate_repair_missing();
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET TRUE;
--> statement-breakpoint
SET LOCAL ROLE stella_entity_gate;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.entity_feature_gate_write(), public.entity_feature_gate_propagate(), public.entity_feature_gate_repair_missing() FROM SESSION_USER;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET FALSE;
--> statement-breakpoint
GRANT SELECT ("workspace_id", "organization_id", "entity_feature_gate", "covering_id", "original_id"), UPDATE ("entity_feature_gate") ON public."correspondence_coverings" TO stella_entity_gate;
