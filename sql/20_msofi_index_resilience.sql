ALTER TABLE public.library_index_jobs
    ADD COLUMN IF NOT EXISTS checkpoint text,
    ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS failure_category text;

ALTER TABLE public.library_drive_folder_syncs
    ADD COLUMN IF NOT EXISTS checkpoint text,
    ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS retry_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS failure_category text;

ALTER TABLE public.library_documents
    ADD COLUMN IF NOT EXISTS discovery_source text,
    ADD COLUMN IF NOT EXISTS discovered_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_sync_attempt_at timestamptz;

CREATE INDEX IF NOT EXISTS library_index_jobs_stale_processing_idx
    ON public.library_index_jobs (started_at)
    WHERE status = 'processing';

CREATE OR REPLACE FUNCTION public.claim_msofi_library_job()
RETURNS SETOF public.library_index_jobs
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
    WITH next_job AS (
        SELECT id
        FROM public.library_index_jobs
        WHERE status = 'queued'
           OR (
               status = 'processing'
               AND coalesce(lease_expires_at, started_at + interval '15 minutes') < now()
           )
        ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
    )
    UPDATE public.library_index_jobs AS jobs
    SET status = 'processing',
        attempts = jobs.attempts + 1,
        retry_count = jobs.retry_count + CASE WHEN jobs.status = 'processing' THEN 1 ELSE 0 END,
        started_at = now(),
        lease_expires_at = now() + interval '15 minutes',
        error_message = CASE WHEN jobs.status = 'processing'
            THEN 'Processing lease expired; retrying from the last checkpoint.'
            ELSE NULL
        END
    FROM next_job
    WHERE jobs.id = next_job.id
    RETURNING jobs.*;
$$;

REVOKE ALL ON FUNCTION public.claim_msofi_library_job() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_msofi_library_job() TO service_role;
