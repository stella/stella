SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- The previous three-column invoice_link_settlement remains callable until
-- all API tasks use invoice_link_balance, then it can be retired.
-- stella-migration-safety: reviewed security-definer - Fixed search path and app-only execute. Only live in-tenant tokens receive aggregate amounts. Rollback uses the previous projection.
CREATE FUNCTION "invoice_link_balance"(p_token_hash text)
RETURNS TABLE ("latest_paid_on" date, "paid_amount" bigint, "credited_amount" bigint, "refunded_amount" bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT max(p.paid_on), COALESCE(sum(p.amount), 0)::bigint,
         GREATEST(credits.credited - credits.refunded,
                  LEAST(credits.credited, abs(i.total_amount) - COALESCE(sum(p.amount), 0)))::bigint,
         credits.refunded::bigint
    FROM public.invoice_link_scope(p_token_hash) s
    JOIN public.invoices i ON i.id = s.invoice_id AND i.organization_id = s.organization_id
    CROSS JOIN LATERAL (
          SELECT COALESCE(sum(abs(c.total_amount)), 0) AS credited,
                 COALESCE(sum((SELECT COALESCE(sum(r.amount), 0)
                                  FROM public.invoice_payments r
                                 WHERE r.invoice_id = c.id AND r.organization_id = c.organization_id
                                   AND r.voided_at IS NULL)), 0) AS refunded
            FROM public.invoices c
           WHERE c.original_invoice_id = i.id
             AND c.organization_id = i.organization_id
             AND c.document_type = 'credit_note'
             AND c.status IN ('finalized', 'sent', 'paid')
    ) credits
    LEFT JOIN public.invoice_payments p ON p.invoice_id = i.id AND p.organization_id = i.organization_id AND p.voided_at IS NULL
   WHERE s.organization_id = NULLIF(pg_catalog.current_setting('app.organization_id', true), '')
   GROUP BY i.id, credits.credited, credits.refunded
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "invoice_link_balance"(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "invoice_link_balance"(text) TO stella;
