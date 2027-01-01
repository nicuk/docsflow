-- Close two gaps left by earlier migrations.
--
-- 1. Postgres lets every role execute a new function unless told otherwise, so
--    GRANT ... TO service_role did not stop `anon` or `authenticated` from
--    calling these through /rest/v1/rpc. They are SECURITY DEFINER, which skips
--    row-level security: anyone holding the public key could read every
--    tenant's queued jobs, reset jobs, or make themselves admin of a new tenant
--    under another user's id. Only the server calls them, with the service role.
--
-- 2. onboarding_responses and tenant_admins were created without row-level
--    security. With it on and no policy, only the service role gets through.
--    Policies that already exist on a deployed database keep working.
--
-- Safe to run more than once. Deployed databases differ in which version of
-- complete_onboarding_atomic they have, so each function is checked first.

DO $$
BEGIN
  IF to_regprocedure('public.get_pending_jobs(integer)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.get_pending_jobs(INT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.get_pending_jobs(INT) TO service_role;
  END IF;

  IF to_regprocedure('public.reset_stale_jobs(integer)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.reset_stale_jobs(INT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.reset_stale_jobs(INT) TO service_role;
  END IF;

  IF to_regprocedure('public.get_job_stats(uuid)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.get_job_stats(UUID) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.get_job_stats(UUID) TO service_role;
  END IF;

  IF to_regprocedure('public.complete_onboarding_atomic(uuid, text, text, text, jsonb)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.complete_onboarding_atomic(UUID, TEXT, TEXT, TEXT, JSONB)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.complete_onboarding_atomic(UUID, TEXT, TEXT, TEXT, JSONB) TO service_role;
  END IF;

  IF to_regprocedure('public.complete_onboarding_atomic(uuid, jsonb)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.complete_onboarding_atomic(UUID, JSONB) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.complete_onboarding_atomic(UUID, JSONB) TO service_role;
  END IF;
END $$;

ALTER TABLE IF EXISTS public.onboarding_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.tenant_admins ENABLE ROW LEVEL SECURITY;
