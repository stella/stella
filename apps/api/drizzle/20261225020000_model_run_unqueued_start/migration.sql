-- requires: 20261112203235_model_run_caps_owner
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- The counter function as before, and one rule more: a run that ends before it
-- was queued gives back its start along with its slot, when the counter still
-- counts the day the run was created on. The triggers keep calling the function
-- by name, so no run table is locked or altered.
CREATE OR REPLACE FUNCTION maintain_model_run_budget()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_kind text := TG_ARGV[0];
  v_setting text := replace(TG_ARGV[0], '-', '_');
  v_org varchar(128);
  v_delta integer;
  v_day date;
  v_budget public.model_run_budgets%ROWTYPE;
  v_active_limit integer;
  v_daily_limit integer;
  v_starts integer;
  v_returned integer := 0;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id <> OLD.organization_id THEN
      RAISE EXCEPTION 'model run organization is immutable'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'model_run_organization_immutable';
    END IF;
    v_delta := (NEW.status IN ('queued', 'running'))::integer - (OLD.status IN ('queued', 'running'))::integer;
    IF v_delta = 0 THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'INSERT' THEN
    v_delta := (NEW.status IN ('queued', 'running'))::integer;
  ELSE
    v_delta := -(OLD.status IN ('queued', 'running'))::integer;
    IF v_delta = 0 THEN RETURN OLD; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN v_org := OLD.organization_id;
  ELSE v_org := NEW.organization_id; END IF;

  -- AFTER INSERT: a document-conflict no-op consumes no budget.
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.model_run_budgets (organization_id, run_kind)
      VALUES (v_org, v_kind) ON CONFLICT DO NOTHING;
  END IF;
  SELECT * INTO v_budget FROM public.model_run_budgets
    WHERE organization_id = v_org AND run_kind = v_kind FOR UPDATE;
  IF NOT FOUND THEN
    -- Organization deletion may cascade its counter before its run rows.
    IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.organization WHERE id = v_org) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'model run organization counter is unavailable'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'model_run_budget_required';
  END IF;
  v_day := public.stella_model_run_day(clock_timestamp());
  v_active_limit := coalesce(nullif(current_setting('app.model_run_active_limit_' || v_setting, true), '')::integer, v_budget.active_limit);
  v_daily_limit := coalesce(nullif(current_setting('app.model_run_daily_limit_' || v_setting, true), '')::integer, v_budget.daily_limit);
  v_starts := CASE WHEN v_budget.starts_day = v_day THEN v_budget.starts_today ELSE 0 END;
  IF current_user = 'stella' AND v_delta > 0 AND v_budget.active_runs + v_delta > v_active_limit THEN
    RAISE EXCEPTION 'active model run limit reached'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'model_run_active_cap';
  END IF;
  IF current_user = 'stella' AND TG_OP = 'INSERT' AND v_starts >= v_daily_limit THEN
    RAISE EXCEPTION 'daily model run limit reached'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'model_run_daily_cap';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_returned := (OLD.status = 'queued' AND NEW.status = 'failed'
      AND NEW.error_code IS NOT DISTINCT FROM 'enqueue_failed'
      AND v_budget.starts_day = public.stella_model_run_day(OLD.created_at)
      AND v_budget.starts_today > 0)::integer;
  END IF;
  UPDATE public.model_run_budgets SET
    active_runs = active_runs + v_delta,
    starts_day = CASE WHEN TG_OP = 'INSERT' THEN v_day ELSE starts_day END,
    starts_today = CASE WHEN TG_OP = 'INSERT' THEN v_starts + 1 ELSE starts_today - v_returned END,
    active_limit = CASE WHEN TG_OP = 'INSERT' THEN v_active_limit ELSE active_limit END,
    daily_limit = CASE WHEN TG_OP = 'INSERT' THEN v_daily_limit ELSE daily_limit END
    WHERE organization_id = v_org AND run_kind = v_kind;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
