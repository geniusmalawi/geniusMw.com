# Msofi AI Gemini configuration

The browser application is hosted by Cloudflare Pages, but Gemini requests are
handled by the Supabase Edge Function `msofi-ai`. Do not add provider
credentials to Cloudflare Pages variables or frontend files.

Configure these values as **Supabase Edge Function secrets** for every Supabase
project used by production or preview:

- `GEMINI_API_KEY` — a valid Gemini API key or authorization key. Use a key
  restricted to the Generative Language API. Google documents that unrestricted
  standard keys are rejected; authorization keys are supported.
- `GEMINI_MODEL` — optional primary model. When omitted, the service discovers
  models that support `generateContent` and verifies them with this API key.
- `GEMINI_FALLBACK_MODELS` — optional comma-separated fallbacks. The service
  verifies configured names against the provider model catalog before use.

The model identifiers above are listed as stable models in
[Google's Gemini model documentation](https://ai.google.dev/gemini-api/docs/models).
Review Google's [API key guidance](https://ai.google.dev/gemini-api/docs/api-key)
and confirm that the project owning the key has model access, API enablement,
billing and quota.

Set the secrets independently in every Supabase project used for production
and preview. Deploy both functions from the repository root after review:

```powershell
supabase functions deploy msofi-ai
supabase functions deploy msofi-library
```

The authenticated `health` action on `msofi-ai` checks the primary model,
fallbacks and book-library service. Send a POST body of
`{"action":"health"}` with a valid Super Admin bearer token. It calls the
`health` action on `msofi-library`, which separately checks the indexed library
database and the MEBV catalog. Both actions require a Super Admin and return
status only, never secrets. Keep the existing `MEBV_SUPABASE_URL` and
`MEBV_SUPABASE_SERVICE_ROLE_KEY` configured for the library function.

The Pages production origin `https://geniusmw-com.pages.dev` is explicitly
allowed by `msofi-library`. Add other deployed origins individually to its
CORS allowlist if using additional custom domains or Pages preview aliases.
