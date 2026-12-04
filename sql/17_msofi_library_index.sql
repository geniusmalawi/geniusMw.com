CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

DO $$
DECLARE
    vector_schema text;
    trigram_schema text;
BEGIN
    SELECT n.nspname INTO vector_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'vector';

    SELECT n.nspname INTO trigram_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm';

    IF vector_schema IS DISTINCT FROM 'extensions' OR trigram_schema IS DISTINCT FROM 'extensions' THEN
        RAISE EXCEPTION 'Move the vector and pg_trgm extensions to the extensions schema before applying the Msofi library index migration.';
    END IF;
END;
$$;

GRANT USAGE ON SCHEMA extensions TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.library_documents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_book_id text,
    source_catalog_updated_at timestamptz,
    drive_file_id text NOT NULL UNIQUE,
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    subject text NOT NULL DEFAULT '',
    level text NOT NULL DEFAULT '',
    category text NOT NULL DEFAULT 'Library',
    mime_type text NOT NULL DEFAULT '',
    visibility text NOT NULL DEFAULT 'private'
        CHECK (visibility IN ('public', 'private')),
    source_modified_at timestamptz,
    source_checksum text,
    content_sha256 text,
    current_revision uuid,
    section_count integer NOT NULL DEFAULT 0,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'processing', 'indexed', 'failed')),
    error_message text,
    indexed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.library_document_chunks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id uuid NOT NULL REFERENCES public.library_documents(id) ON DELETE CASCADE,
    revision_id uuid NOT NULL,
    section_number integer NOT NULL,
    page_number integer,
    content text NOT NULL,
    embedding extensions.vector(768),
    search_vector tsvector GENERATED ALWAYS AS (
        to_tsvector('english'::regconfig, coalesce(content, ''))
    ) STORED,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (document_id, revision_id, section_number)
);

CREATE TABLE IF NOT EXISTS public.library_index_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_type text NOT NULL CHECK (job_type IN ('sync_catalog', 'index_document')),
    document_id uuid REFERENCES public.library_documents(id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    error_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    CHECK (
        (job_type = 'sync_catalog' AND document_id IS NULL)
        OR (job_type = 'index_document' AND document_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS library_documents_public_status_idx
    ON public.library_documents (visibility, status, indexed_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS library_documents_source_book_idx
    ON public.library_documents (source_book_id)
    WHERE source_book_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS library_chunks_document_revision_idx
    ON public.library_document_chunks (document_id, revision_id, section_number);
CREATE INDEX IF NOT EXISTS library_chunks_search_vector_idx
    ON public.library_document_chunks USING gin (search_vector);
CREATE INDEX IF NOT EXISTS library_chunks_embedding_idx
    ON public.library_document_chunks USING hnsw (embedding extensions.vector_cosine_ops)
    WHERE embedding IS NOT NULL;
CREATE INDEX IF NOT EXISTS library_index_jobs_queue_idx
    ON public.library_index_jobs (created_at)
    WHERE status = 'queued';
CREATE UNIQUE INDEX IF NOT EXISTS library_index_jobs_active_document_idx
    ON public.library_index_jobs (document_id)
    WHERE job_type = 'index_document' AND status IN ('queued', 'processing');
CREATE UNIQUE INDEX IF NOT EXISTS library_index_jobs_active_sync_idx
    ON public.library_index_jobs (job_type)
    WHERE job_type = 'sync_catalog' AND status IN ('queued', 'processing');

ALTER TABLE public.library_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.library_document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.library_index_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated users read published indexed library documents"
    ON public.library_documents;
CREATE POLICY "Authenticated users read published indexed library documents"
    ON public.library_documents
    FOR SELECT TO authenticated
    USING (visibility = 'public' AND status = 'indexed');

DROP POLICY IF EXISTS "Authenticated users read published library sections"
    ON public.library_document_chunks;
CREATE POLICY "Authenticated users read published library sections"
    ON public.library_document_chunks
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.library_documents d
            WHERE d.id = library_document_chunks.document_id
              AND d.current_revision = library_document_chunks.revision_id
              AND d.visibility = 'public'
              AND d.status = 'indexed'
        )
    );

REVOKE ALL ON public.library_index_jobs FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.library_documents FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.library_document_chunks FROM anon, authenticated;
GRANT SELECT ON public.library_documents, public.library_document_chunks TO authenticated;
GRANT ALL ON public.library_documents, public.library_document_chunks, public.library_index_jobs TO service_role;

CREATE OR REPLACE FUNCTION public.search_msofi_library(
    p_query text,
    p_embedding extensions.vector(768) DEFAULT NULL,
    p_subject text DEFAULT NULL,
    p_level text DEFAULT NULL,
    p_document_id uuid DEFAULT NULL,
    p_limit integer DEFAULT 5
)
RETURNS TABLE (
    document_id uuid,
    title text,
    description text,
    subject text,
    level text,
    category text,
    page_number integer,
    section_number integer,
    excerpt text,
    relevance double precision
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, extensions
AS $$
    WITH query_terms AS (
        SELECT websearch_to_tsquery('english', coalesce(p_query, '')) AS tsq
    ),
    scored AS (
        SELECT
            d.id AS document_id,
            d.title,
            d.description,
            d.subject,
            d.level,
            d.category,
            c.page_number,
            c.section_number,
            c.content,
            (
                CASE
                    WHEN p_embedding IS NULL OR c.embedding IS NULL THEN 0
                    ELSE greatest(0, 1 - (c.embedding <=> p_embedding))
                END * 0.65
                + coalesce(ts_rank(c.search_vector, query_terms.tsq), 0) * 0.25
                + coalesce(extensions.word_similarity(p_query, d.title || ' ' || d.subject || ' ' || d.level), 0) * 0.10
            ) AS score
        FROM public.library_documents d
        JOIN public.library_document_chunks c
          ON c.document_id = d.id
         AND c.revision_id = d.current_revision
        CROSS JOIN query_terms
        WHERE (
              d.visibility = 'public'
              OR (
                  d.visibility = 'private'
                  AND p_document_id = d.id
                  AND current_setting('request.jwt.claim.role', true) = 'service_role'
              )
          )
          AND d.status = 'indexed'
          AND (p_document_id IS NULL OR d.id = p_document_id)
          AND (nullif(trim(p_subject), '') IS NULL OR d.subject ILIKE '%' || trim(p_subject) || '%')
          AND (nullif(trim(p_level), '') IS NULL OR d.level ILIKE '%' || trim(p_level) || '%')
    ),
    ranked AS (
        SELECT
            scored.*,
            row_number() OVER (PARTITION BY scored.document_id ORDER BY scored.score DESC) AS section_rank
        FROM scored
    )
    SELECT
        ranked.document_id,
        ranked.title,
        ranked.description,
        ranked.subject,
        ranked.level,
        ranked.category,
        ranked.page_number,
        ranked.section_number,
        left(ranked.content, 900) AS excerpt,
        ranked.score AS relevance
    FROM ranked
    WHERE (p_document_id IS NOT NULL OR ranked.section_rank = 1)
      AND (
          (p_embedding IS NOT NULL AND ranked.score >= 0.22)
          OR (p_embedding IS NULL AND ranked.score >= 0.01)
      )
    ORDER BY ranked.score DESC, ranked.title
    LIMIT greatest(1, least(coalesce(p_limit, 5), 10));
$$;

REVOKE ALL ON FUNCTION public.search_msofi_library(text, extensions.vector, text, text, uuid, integer)
    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_msofi_library(text, extensions.vector, text, text, uuid, integer)
    TO authenticated, service_role;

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
           OR (status = 'processing' AND started_at < now() - interval '15 minutes')
        ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
    )
    UPDATE public.library_index_jobs AS jobs
    SET status = 'processing',
        attempts = jobs.attempts + 1,
        started_at = now(),
        error_message = NULL
    FROM next_job
    WHERE jobs.id = next_job.id
    RETURNING jobs.*;
$$;

REVOKE ALL ON FUNCTION public.claim_msofi_library_job() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_msofi_library_job() TO service_role;
