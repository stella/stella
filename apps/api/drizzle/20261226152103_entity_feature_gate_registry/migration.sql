SET lock_timeout = '2s';
SET statement_timeout = '5min';
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO stella_entity_gate;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET TRUE;
--> statement-breakpoint
SET LOCAL ROLE stella_entity_gate;
--> statement-breakpoint
-- stella-migration-safety: reviewed security-definer - the gate routine as before, replaced in place as its owner, the gate role, which is neither superuser nor BYPASSRLS; a parent row without a matter no longer adds an empty one to the matters its dependents ask for. Only comments can have such rows.
CREATE OR REPLACE FUNCTION public.entity_feature_gate_value(table_name text, row_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = on SET jit = off AS $function$
DECLARE
  descriptor jsonb;
  reference jsonb;
  parent_descriptor jsonb;
  parent_row jsonb;
  parent_value jsonb;
  state text := 'open';
  workspace_ids uuid[] := '{}';
  organization_ids text[] := '{}';
BEGIN
  IF table_name = 'entities' THEN
    RETURN jsonb_build_object('state', CASE WHEN row_data->>'list_item_type' IS NULL
      OR row_data->>'list_item_type' = 'task' THEN 'open' ELSE 'legal-lists' END,
      'workspaceIds', '[]'::jsonb, 'organizationIds', '[]'::jsonb);
  END IF;
  descriptor := public.entity_feature_gate_graph() -> table_name;
  IF descriptor IS NULL THEN
    RAISE EXCEPTION 'Unregistered entity feature relation: %', table_name;
  END IF;
  -- References are ordered by parent relation and column; concurrent child
  -- writers take compatible SHARE locks, which exclude parent reclassification.
  FOR reference IN SELECT value FROM jsonb_array_elements(descriptor->'refs') LOOP
    IF row_data->>(reference->>'column') IS NULL THEN CONTINUE; END IF;
    parent_descriptor := public.entity_feature_gate_graph() -> (reference->>'parent');
    parent_row := NULL;
    EXECUTE format('SELECT %s FROM public.%I p WHERE p.id = $1::uuid FOR SHARE',
      parent_descriptor->>'projection', reference->>'parent')
      INTO parent_row USING row_data->>(reference->>'column');
    IF parent_row IS NULL THEN
      state := 'missing';
      CONTINUE;
    END IF;
    IF reference->>'parent' = 'entities'
      OR parent_row->>'entity_feature_gate' = 'pending' THEN
      parent_value := public.entity_feature_gate_value(reference->>'parent', parent_row);
    ELSE
      parent_value := jsonb_build_object('state', parent_row->>'entity_feature_gate',
        'workspaceIds', coalesce(parent_row->'entity_feature_workspace_ids', '[]'::jsonb),
        'organizationIds', coalesce(parent_row->'entity_feature_organization_ids', '[]'::jsonb));
    END IF;
    IF parent_value->>'state' = 'missing' THEN state := 'missing';
    ELSIF state = 'open' AND parent_value->>'state' = 'legal-lists' THEN state := 'legal-lists';
    ELSIF parent_value->>'state' NOT IN ('open', 'legal-lists') THEN
      RAISE EXCEPTION 'Invalid parent entity feature gate';
    END IF;
    -- Paired row scope already enforces these requirements. Only inherited
    -- scope needs array accumulation and normalization.
    IF (descriptor->>'needsWorkspace')::boolean THEN
      workspace_ids := workspace_ids || ARRAY(SELECT value::uuid
        FROM jsonb_array_elements_text(parent_value->'workspaceIds'));
      -- A comment in a chat belongs to no matter, so it asks for none.
      IF (parent_descriptor->>'ownWorkspace')::boolean
        AND parent_row->>'workspace_id' IS NOT NULL THEN
        workspace_ids := array_append(workspace_ids, (parent_row->>'workspace_id')::uuid);
      END IF;
    END IF;
    IF (descriptor->>'needsOrganization')::boolean THEN
      organization_ids := organization_ids || ARRAY(SELECT value
        FROM jsonb_array_elements_text(parent_value->'organizationIds'));
      IF (parent_descriptor->>'ownOrganization')::boolean THEN
        organization_ids := array_append(organization_ids, parent_row->>'organization_id');
      END IF;
    END IF;
  END LOOP;
  IF (descriptor->>'needsWorkspace')::boolean THEN
    SELECT coalesce(array_agg(DISTINCT id ORDER BY id), '{}') INTO workspace_ids
      FROM unnest(workspace_ids) id
      WHERE NOT ((descriptor->>'ownWorkspace')::boolean
        AND id = (row_data->>'workspace_id')::uuid);
  END IF;
  IF (descriptor->>'needsOrganization')::boolean THEN
    SELECT coalesce(array_agg(DISTINCT id ORDER BY id), '{}') INTO organization_ids
      FROM unnest(organization_ids) id
      WHERE NOT ((descriptor->>'ownOrganization')::boolean
        AND id = row_data->>'organization_id');
  END IF;
  RETURN jsonb_build_object('state', state, 'workspaceIds', workspace_ids,
    'organizationIds', organization_ids);
END
$function$;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
-- stella-migration-safety: reviewed grant-privileges - the migrator is already a member of the gate role; this only allows SET ROLE around the generated gate statements and withdraws it after them, as the gate migration does
GRANT stella_entity_gate TO CURRENT_USER WITH SET FALSE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM stella_entity_gate;
