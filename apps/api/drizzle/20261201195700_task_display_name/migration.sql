SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- A task's title comes from its name alone. Replacing the function updates
-- future projections without rewriting existing rows.
CREATE OR REPLACE FUNCTION stella_entity_display_name(
  entity_name text,
  entity_kind text,
  entity_workspace_id uuid,
  entity_current_version_id uuid
)
RETURNS varchar(512)
LANGUAGE sql
STABLE
AS $function$
  SELECT LEFT(
    CASE WHEN entity_kind = 'task' THEN entity_name ELSE
      COALESCE(
        NULLIF(entity_name, ''),
        (
          SELECT NULLIF(f."content"->>'fileName', '')
          FROM "fields" f
          WHERE f."workspace_id" = entity_workspace_id
            AND f."entity_version_id" = entity_current_version_id
            AND f."content"->>'type' = 'file'
          ORDER BY f."property_id" ASC
          LIMIT 1
        ),
        (
          SELECT NULLIF(BTRIM(f."content"->>'value'), '')
          FROM "fields" f
          WHERE f."workspace_id" = entity_workspace_id
            AND f."entity_version_id" = entity_current_version_id
            AND f."content"->>'type' = 'text'
          ORDER BY f."property_id" ASC
          LIMIT 1
        ),
        CASE WHEN entity_kind = 'folder' THEN 'Untitled Folder' ELSE 'Untitled' END
      )
    END,
    512
  )::varchar(512)
$function$;
