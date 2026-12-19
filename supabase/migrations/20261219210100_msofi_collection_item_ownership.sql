DROP POLICY IF EXISTS "Users manage collection items" ON public.msofi_collection_items;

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
