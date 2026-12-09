ALTER TABLE public.library_documents
    ADD COLUMN IF NOT EXISTS author text,
    ADD COLUMN IF NOT EXISTS cover_url text,
    ADD COLUMN IF NOT EXISTS publisher text,
    ADD COLUMN IF NOT EXISTS publication_year integer,
    ADD COLUMN IF NOT EXISTS license text,
    ADD COLUMN IF NOT EXISTS source_url text,
    ADD COLUMN IF NOT EXISTS file_name text,
    ADD COLUMN IF NOT EXISTS file_size bigint;

DROP FUNCTION IF EXISTS public.search_msofi_library(text, extensions.vector, text, text, uuid, integer);

CREATE FUNCTION public.search_msofi_library(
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
    author text,
    cover_url text,
    publisher text,
    publication_year integer,
    license text,
    source_url text,
    file_name text,
    file_size bigint,
    mime_type text,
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
            d.author,
            d.cover_url,
            d.publisher,
            d.publication_year,
            d.license,
            d.source_url,
            d.file_name,
            d.file_size,
            d.mime_type,
            c.page_number,
            c.section_number,
            c.content,
            (
                CASE
                    WHEN p_embedding IS NULL OR c.embedding IS NULL THEN 0
                    ELSE greatest(0, 1 - (c.embedding <=> p_embedding))
                END * 0.65
                + greatest(
                    coalesce(ts_rank(c.search_vector, query_terms.tsq), 0),
                    coalesce(ts_rank(
                        to_tsvector(
                            'english'::regconfig,
                            coalesce(d.title, '') || ' ' || coalesce(d.author, '') || ' ' ||
                            coalesce(d.description, '') || ' ' || coalesce(d.subject, '') || ' ' ||
                            coalesce(d.level, '') || ' ' || coalesce(d.publisher, '')
                        ),
                        query_terms.tsq
                    ), 0)
                ) * 0.25
                + coalesce(extensions.word_similarity(
                    p_query,
                    coalesce(d.title, '') || ' ' || coalesce(d.author, '') || ' ' ||
                    coalesce(d.subject, '') || ' ' || coalesce(d.level, '')
                ), 0) * 0.10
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
        ranked.author,
        ranked.cover_url,
        ranked.publisher,
        ranked.publication_year,
        ranked.license,
        ranked.source_url,
        ranked.file_name,
        ranked.file_size,
        ranked.mime_type,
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
