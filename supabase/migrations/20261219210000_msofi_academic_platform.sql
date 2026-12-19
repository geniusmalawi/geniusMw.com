CREATE TABLE IF NOT EXISTS public.msofi_workspace_documents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_document_id text,
    title text NOT NULL,
    source_type text NOT NULL DEFAULT 'library',
    mime_type text NOT NULL DEFAULT 'application/octet-stream',
    file_name text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, source_document_id)
);

CREATE TABLE IF NOT EXISTS public.msofi_collections (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS public.msofi_collection_items (
    collection_id uuid NOT NULL REFERENCES public.msofi_collections(id) ON DELETE CASCADE,
    workspace_document_id uuid NOT NULL REFERENCES public.msofi_workspace_documents(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (collection_id, workspace_document_id)
);

CREATE TABLE IF NOT EXISTS public.msofi_reading_progress (
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_document_id text NOT NULL,
    page_number integer NOT NULL DEFAULT 1 CHECK (page_number > 0),
    progress_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
    last_read_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, source_document_id)
);

CREATE TABLE IF NOT EXISTS public.msofi_bookmarks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_document_id text NOT NULL,
    page_number integer NOT NULL DEFAULT 1 CHECK (page_number > 0),
    label text NOT NULL DEFAULT '',
    note text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_highlights (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_document_id text NOT NULL,
    page_number integer NOT NULL DEFAULT 1 CHECK (page_number > 0),
    selected_text text NOT NULL,
    note text NOT NULL DEFAULT '',
    color text NOT NULL DEFAULT 'yellow',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_personal_notes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_document_id text,
    title text NOT NULL,
    content text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_study_sets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_document_id text,
    title text NOT NULL,
    study_type text NOT NULL CHECK (study_type IN ('flashcards', 'quiz', 'exam', 'revision_plan')),
    content jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_quiz_attempts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    study_set_id uuid REFERENCES public.msofi_study_sets(id) ON DELETE SET NULL,
    answers jsonb NOT NULL DEFAULT '[]'::jsonb,
    score numeric(5,2),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_revision_plans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    subject text NOT NULL,
    exam_date date,
    topics jsonb NOT NULL DEFAULT '[]'::jsonb,
    schedule jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_generated_documents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    title text NOT NULL,
    format text NOT NULL CHECK (format IN ('pptx', 'docx', 'pdf')),
    mime_type text NOT NULL,
    storage_path text NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.msofi_audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_id uuid,
    action text NOT NULL,
    entity_type text NOT NULL,
    entity_id text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS msofi_workspace_documents_user_idx ON public.msofi_workspace_documents(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS msofi_reading_progress_user_idx ON public.msofi_reading_progress(user_id, last_read_at DESC);
CREATE INDEX IF NOT EXISTS msofi_study_sets_user_idx ON public.msofi_study_sets(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS msofi_generated_documents_user_idx ON public.msofi_generated_documents(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS msofi_audit_logs_created_idx ON public.msofi_audit_logs(created_at DESC);

ALTER TABLE public.msofi_workspace_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_collection_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_reading_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_highlights ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_personal_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_study_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_quiz_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_revision_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_generated_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.msofi_audit_logs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users manage their workspace documents"
    ON public.msofi_workspace_documents FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage their collections"
    ON public.msofi_collections FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage collection items"
    ON public.msofi_collection_items FOR ALL TO authenticated
    USING (
        EXISTS (SELECT 1 FROM public.msofi_collections c WHERE c.id = collection_id AND c.user_id = auth.uid())
        AND EXISTS (SELECT 1 FROM public.msofi_workspace_documents d WHERE d.id = workspace_document_id AND d.user_id = auth.uid())
    )
    WITH CHECK (
        EXISTS (SELECT 1 FROM public.msofi_collections c WHERE c.id = collection_id AND c.user_id = auth.uid())
        AND EXISTS (SELECT 1 FROM public.msofi_workspace_documents d WHERE d.id = workspace_document_id AND d.user_id = auth.uid())
    );
CREATE POLICY "Users manage reading progress"
    ON public.msofi_reading_progress FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage bookmarks"
    ON public.msofi_bookmarks FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage highlights"
    ON public.msofi_highlights FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage personal notes"
    ON public.msofi_personal_notes FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage study sets"
    ON public.msofi_study_sets FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage quiz attempts"
    ON public.msofi_quiz_attempts FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage revision plans"
    ON public.msofi_revision_plans FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage generated documents"
    ON public.msofi_generated_documents FOR ALL TO authenticated
    USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

REVOKE ALL ON public.msofi_audit_logs FROM anon, authenticated;
GRANT ALL ON public.msofi_workspace_documents, public.msofi_collections,
    public.msofi_collection_items, public.msofi_reading_progress,
    public.msofi_bookmarks, public.msofi_highlights, public.msofi_personal_notes,
    public.msofi_study_sets, public.msofi_quiz_attempts,
    public.msofi_revision_plans, public.msofi_generated_documents TO authenticated;
GRANT ALL ON public.msofi_audit_logs TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'msofi-generated',
    'msofi-generated',
    false,
    20971520,
    ARRAY['application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'application/pdf']
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;
