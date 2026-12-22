-- requires: 20261025104500_per_seat_member_capacity
-- requires: 20261124143100_sso_provisioning_and_seats
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The member insert trigger reads this bound under its organization lock.
-- PostgreSQL LEAST ignores nulls, so either bound can apply on its own.
CREATE OR REPLACE FUNCTION "organization_member_capacity"(p_organization_id text)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT LEAST(
    (SELECT seat_limit FROM public.organization_sso_policy
      WHERE organization_id = p_organization_id),
    (SELECT CASE ep.price_basis
       WHEN 'per_seat' THEN LEAST(ep.max_members, ep.seats)
       ELSE ep.max_members
     END
     FROM public.organization_effective_policy(p_organization_id) ep
     JOIN public.organization_access_states s
       ON s.organization_id = p_organization_id
     WHERE s.state <> 'self_managed_keys')
  )
$$;
