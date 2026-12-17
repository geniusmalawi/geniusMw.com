ALTER TABLE public.library_documents
    ADD COLUMN IF NOT EXISTS source_provider text NOT NULL DEFAULT 'mebv'
        CHECK (source_provider IN ('mebv', 'google_drive')),
    ADD COLUMN IF NOT EXISTS source_folder_id text,
    ADD COLUMN IF NOT EXISTS parent_folder_id text,
    ADD COLUMN IF NOT EXISTS thumbnail_url text,
    ADD COLUMN IF NOT EXISTS can_download boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS library_documents_drive_folder_idx
    ON public.library_documents (source_folder_id, status)
    WHERE source_provider = 'google_drive';

CREATE OR REPLACE VIEW public.library_drive_folder_index_counts AS
SELECT
    source_folder_id AS folder_id,
    status,
    count(*)::integer AS document_count
FROM public.library_documents
WHERE source_provider = 'google_drive'
  AND source_folder_id IS NOT NULL
GROUP BY source_folder_id, status;

REVOKE ALL ON public.library_drive_folder_index_counts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.library_drive_folder_index_counts TO service_role;

CREATE TABLE IF NOT EXISTS public.library_drive_folder_syncs (
    folder_id text PRIMARY KEY,
    access_status text NOT NULL DEFAULT 'not_tested'
        CHECK (access_status IN ('not_tested', 'connected', 'partial', 'inaccessible', 'error')),
    discovered_file_count integer NOT NULL DEFAULT 0,
    supported_file_count integer NOT NULL DEFAULT 0,
    indexed_file_count integer NOT NULL DEFAULT 0,
    queued_file_count integer NOT NULL DEFAULT 0,
    failed_file_count integer NOT NULL DEFAULT 0,
    indexing_status text NOT NULL DEFAULT 'not_started',
    most_recent_sync timestamptz,
    error_message text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.library_drive_folder_syncs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.library_drive_folder_syncs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.library_drive_folder_syncs TO service_role;

ALTER TABLE public.library_index_jobs
    DROP CONSTRAINT IF EXISTS library_index_jobs_job_type_check;
ALTER TABLE public.library_index_jobs
    ADD CONSTRAINT library_index_jobs_job_type_check
        CHECK (job_type IN ('sync_catalog', 'sync_drive_folders', 'index_document'));

CREATE UNIQUE INDEX IF NOT EXISTS library_index_jobs_active_drive_sync_idx
    ON public.library_index_jobs (job_type)
    WHERE job_type = 'sync_drive_folders' AND status IN ('queued', 'processing');
