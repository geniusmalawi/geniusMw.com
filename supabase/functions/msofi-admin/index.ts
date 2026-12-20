import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "X-Correlation-ID",
};

type AdminContext = {
  userId: string;
  role: string;
  permissions: string[];
};

function runtime() {
  return {
    url: Deno.env.get("SUPABASE_URL") || "",
    anonKey: Deno.env.get("SUPABASE_ANON_KEY") || "",
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
  };
}

function jsonResponse(payload: unknown, status = 200, requestId = "") {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "X-Correlation-ID": requestId,
    },
  });
}

function serviceClient() {
  const config = runtime();
  if (!config.url || !config.serviceRoleKey) throw new Error("Admin service configuration is unavailable.");
  return createClient(config.url, config.serviceRoleKey);
}

async function authenticate(req: Request) {
  const config = runtime();
  const authorization = req.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ") || !config.url || !config.anonKey) {
    throw Object.assign(new Error("Authentication required."), { status: 401 });
  }
  const response = await fetch(`${config.url.replace(/\/$/, "")}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: config.anonKey },
  });
  if (!response.ok) throw Object.assign(new Error("Your session is invalid or expired."), { status: 401 });
  const user = await response.json();
  if (!user?.id) throw Object.assign(new Error("The authenticated user could not be verified."), { status: 401 });
  return { user, authorization };
}

async function getAdminContext(userId: string): Promise<AdminContext> {
  const client = serviceClient();
  const { data: profile, error } = await client
    .from("profiles")
    .select("role, account_status")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw new Error(`Unable to verify administrator privileges: ${error.message}`);
  const role = String(profile?.role || "user");
  if (profile?.account_status === "suspended") {
    throw Object.assign(new Error("This administrator account is suspended."), { status: 403 });
  }
  if (role === "super_admin") return { userId, role, permissions: ["*"] };
  const adminRoles = new Set([
    "admin",
    "library_manager",
    "academic_manager",
    "support_admin",
    "analytics_viewer",
  ]);
  if (!adminRoles.has(role)) {
    throw Object.assign(new Error("Administrator access is required."), { status: 403 });
  }
  const { data: permissionRow, error: permissionError } = await client
    .from("msofi_admin_permissions")
    .select("permissions")
    .eq("user_id", userId)
    .maybeSingle();
  if (permissionError) throw new Error(`Unable to verify administrator permissions: ${permissionError.message}`);
  const permissions = Array.isArray(permissionRow?.permissions)
    ? permissionRow.permissions.map((value: unknown) => String(value))
    : [];
  const rolePermissions: Record<string, string[]> = {
    admin: ["command_overview", "users_read", "users_write", "library_read", "audit_read"],
    library_manager: ["command_overview", "library_read"],
    academic_manager: ["command_overview", "academic_read"],
    support_admin: ["command_overview", "users_read"],
    analytics_viewer: ["command_overview", "academic_read"],
  };
  permissions.push(...(rolePermissions[role] || []));
  return { userId, role, permissions: [...new Set(permissions)] };
}

function requirePermission(context: AdminContext, permission: string) {
  if (context.role === "super_admin" || context.permissions.includes("*") || context.permissions.includes(permission)) return;
  throw Object.assign(new Error(`Permission denied: ${permission}.`), { status: 403 });
}

function safeText(value: unknown, fallback = "") {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 2000) : fallback;
}

async function audit(context: AdminContext, action: string, entityType: string, entityId = "", beforeValue: unknown = null, afterValue: unknown = null, correlationId = "") {
  const client = serviceClient();
  const { error } = await client.from("msofi_admin_audit").insert({
    actor_id: context.userId,
    action,
    entity_type: entityType,
    entity_id: entityId || null,
    before_value: beforeValue,
    after_value: afterValue,
    correlation_id: correlationId || null,
  });
  if (error) throw new Error(`Unable to record the administrative audit entry: ${error.message}`);
}

async function countTable(table: string) {
  const client = serviceClient();
  const { count, error } = await client.from(table).select("*", { count: "exact", head: true });
  if (error) {
    if (/relation .* does not exist|could not find the table/i.test(error.message)) return 0;
    throw new Error(`Unable to count ${table}: ${error.message}`);
  }
  return count || 0;
}

async function countRows(table: string, column: string, predicate: (value: unknown) => boolean) {
  const client = serviceClient();
  const { data, error } = await client.from(table).select(column);
  if (error) {
    if (/relation .* does not exist|could not find the table/i.test(error.message)) return 0;
    throw new Error(`Unable to read ${table}: ${error.message}`);
  }
  return (data || []).filter((row: Record<string, unknown>) => predicate(row[column])).length;
}

async function activitySeries(days: number) {
  const client = serviceClient();
  const safeDays = Math.min(90, Math.max(7, days));
  const start = new Date(Date.now() - safeDays * 86_400_000).toISOString();
  const bucketCount = safeDays <= 7 ? 7 : safeDays <= 30 ? 10 : 15;
  const bucketMs = safeDays * 86_400_000 / bucketCount;
  const tables = [
    { key: "users", table: "profiles", column: "created_at" },
    { key: "ai", table: "ai_chat_history", column: "created_at" },
    { key: "library", table: "library_documents", column: "created_at" },
    { key: "study", table: "msofi_study_sets", column: "created_at" },
  ];
  const series: Record<string, number[]> = {};
  await Promise.all(tables.map(async ({ key, table, column }) => {
    const { data, error } = await client.from(table).select(column).gte(column, start);
    if (error) {
      if (/relation .* does not exist|could not find the table/i.test(error.message)) {
        series[key] = Array(bucketCount).fill(0);
        return;
      }
      throw new Error(`Unable to load ${key} activity: ${error.message}`);
    }
    const values = Array(bucketCount).fill(0);
    const startMs = Date.parse(start);
    for (const row of data || []) {
      const timestamp = Date.parse(String((row as Record<string, unknown>)[column] || ""));
      if (!Number.isFinite(timestamp)) continue;
      const bucket = Math.min(bucketCount - 1, Math.floor((timestamp - startMs) / bucketMs));
      if (bucket >= 0) values[bucket] += 1;
    }
    series[key] = values;
  }));
  return series;
}

async function commandOverview(context: AdminContext, body: Record<string, unknown>) {
  requirePermission(context, "command_overview");
  const client = serviceClient();
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const today = now.toISOString().slice(0, 10);
  const [
    users,
    activeUsers,
    conversations,
    aiRequests,
    aiRequestsToday,
    libraryDocuments,
    indexedDocuments,
    pendingDocuments,
    failedDocuments,
    generatedDocuments,
    studySets,
    quizAttempts,
    auditEntries,
    activity,
  ] = await Promise.all([
    countTable("profiles"),
    countRows("profiles", "last_seen", (value) => typeof value === "string" && value >= thirtyDaysAgo),
    countTable("ai_chat_history"),
    countTable("ai_chat_history"),
    countRows("ai_chat_history", "created_at", (value) => typeof value === "string" && value.slice(0, 10) === today),
    countTable("library_documents"),
    countRows("library_documents", "status", (value) => value === "indexed"),
    countRows("library_documents", "status", (value) => value === "queued" || value === "processing"),
    countRows("library_documents", "status", (value) => value === "failed"),
    countTable("msofi_generated_documents"),
    countTable("msofi_study_sets"),
    countTable("msofi_quiz_attempts"),
    countTable("msofi_admin_audit"),
    activitySeries(Number(body.range) || 30),
  ]);
  const { data: recentAudit, error: auditError } = await client
    .from("msofi_admin_audit")
    .select("id, actor_id, action, entity_type, entity_id, result, correlation_id, created_at")
    .order("created_at", { ascending: false })
    .limit(8);
  if (auditError && !/relation .* does not exist/i.test(auditError.message)) {
    throw new Error(`Unable to load recent administrative activity: ${auditError.message}`);
  }
  return {
    success: true,
    role: context.role,
    permissions: context.permissions,
    metrics: {
      users,
      activeUsers,
      conversations,
      aiRequests,
      aiRequestsToday,
      libraryDocuments,
      indexedDocuments,
      pendingDocuments,
      failedDocuments,
      generatedDocuments,
      studySets,
      quizAttempts,
      auditEntries,
    },
    recent_audit: recentAudit || [],
    activity,
    updated_at: now.toISOString(),
  };
}

async function listUsers(context: AdminContext, body: Record<string, unknown>) {
  requirePermission(context, "users_read");
  const client = serviceClient();
  const search = safeText(body.search).toLowerCase();
  const role = safeText(body.role, "all");
  const status = safeText(body.status, "all");
  const page = Math.min(100, Math.max(1, Number(body.page) || 1));
  const limit = Math.min(100, Math.max(10, Number(body.limit) || 25));
  const offset = (page - 1) * limit;
  let query = client.from("profiles")
    .select("id, full_name, username, email, phone, role, account_status, created_at, last_seen, profile_photo", { count: "exact" })
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (role !== "all") query = query.eq("role", role);
  if (status !== "all") query = query.eq("account_status", status);
  if (search) query = query.or(`full_name.ilike.%${search}%,username.ilike.%${search}%,email.ilike.%${search}%`);
  const { data, count, error } = await query;
  if (error) throw new Error(`Unable to load users: ${error.message}`);
  return { success: true, users: data || [], count: count || 0, page, limit };
}

async function updateUser(context: AdminContext, body: Record<string, unknown>, correlationId: string) {
  requirePermission(context, "users_write");
  const client = serviceClient();
  const userId = safeText(body.user_id);
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("A valid user identifier is required.");
  const { data: before, error: beforeError } = await client.from("profiles")
    .select("id, role, account_status")
    .eq("id", userId)
    .maybeSingle();
  if (beforeError || !before) throw new Error("The requested user was not found.");
  const nextRole = safeText(body.role);
  const nextStatus = safeText(body.account_status);
  const fullName = safeText(body.full_name);
  const phone = safeText(body.phone);
  const email = safeText(body.email);
  if (nextRole && context.role !== "super_admin" && ["super_admin", "admin"].includes(nextRole)) {
    throw Object.assign(new Error("Only Super Admin can assign elevated roles."), { status: 403 });
  }
  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (nextRole) updates.role = nextRole;
  if (nextStatus) updates.account_status = nextStatus;
  if (fullName) updates.full_name = fullName;
  if (phone) updates.phone = phone || null;
  if (email) updates.email = email.toLowerCase();
  if (body.deleted_at === true) updates.deleted_at = new Date().toISOString();
  const { data: after, error } = await client.from("profiles")
    .update(updates)
    .eq("id", userId)
    .select("id, role, account_status")
    .maybeSingle();
  if (error || !after) throw new Error(`Unable to update the user: ${error?.message || "User not found."}`);
  await audit(context, "user_update", "profile", userId, before, after, correlationId);
  return { success: true, user: after };
}

async function createUser(context: AdminContext, body: Record<string, unknown>, correlationId: string) {
  requirePermission(context, "users_write");
  if (context.role !== "super_admin") throw Object.assign(new Error("Only Super Admin can create accounts."), { status: 403 });
  const config = runtime();
  const client = serviceClient();
  const email = safeText(body.email).toLowerCase();
  const password = safeText(body.password);
  const fullName = safeText(body.full_name);
  const role = safeText(body.role, "user");
  if (!email || !password || !fullName) throw new Error("Name, email and temporary password are required.");
  if (!config.url || !config.serviceRoleKey) throw new Error("User creation is not configured.");
  const adminAuth = createClient(config.url, config.serviceRoleKey, { auth: { autoRefreshToken: false } });
  const { data, error } = await adminAuth.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (error || !data?.user) throw new Error(`Unable to create the account: ${error?.message || "No user returned."}`);
  const { error: profileError } = await client.from("profiles").update({
    full_name: fullName,
    role,
    account_status: safeText(body.account_status, "active"),
    phone: safeText(body.phone) || null,
  }).eq("id", data.user.id);
  if (profileError) throw new Error(`Account created but profile update failed: ${profileError.message}`);
  await audit(context, "user_create", "profile", data.user.id, null, { email, role }, correlationId);
  return { success: true, user_id: data.user.id };
}

async function libraryStatus(context: AdminContext) {
  requirePermission(context, "library_read");
  const client = serviceClient();
  const [documents, jobs, folders] = await Promise.all([
    client.from("library_documents")
      .select("id, title, status, visibility, source_provider, section_count, error_message, updated_at, indexed_at")
      .order("updated_at", { ascending: false })
      .limit(100),
    client.from("library_index_jobs")
      .select("id, job_type, status, attempts, error_message, created_at, started_at, finished_at")
      .order("created_at", { ascending: false })
      .limit(50),
    client.from("library_drive_folder_syncs")
      .select("folder_id, access_status, discovered_file_count, supported_file_count, indexed_file_count, queued_file_count, failed_file_count, indexing_status, most_recent_sync, error_message")
      .order("most_recent_sync", { ascending: false }),
  ]);
  for (const response of [documents, jobs, folders]) {
    if (response.error) throw new Error(`Unable to load library diagnostics: ${response.error.message}`);
  }
  return {
    success: true,
    documents: documents.data || [],
    jobs: jobs.data || [],
    drive_folders: folders.data || [],
  };
}

async function auditList(context: AdminContext, body: Record<string, unknown>) {
  requirePermission(context, "audit_read");
  const client = serviceClient();
  const limit = Math.min(100, Math.max(10, Number(body.limit) || 25));
  let query = client.from("msofi_admin_audit")
    .select("id, actor_id, action, entity_type, entity_id, result, correlation_id, created_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (body.action) query = query.ilike("action", `%${safeText(body.action)}%`);
  const { data, error } = await query;
  if (error) throw new Error(`Unable to load audit records: ${error.message}`);
  return { success: true, audit: data || [] };
}

serve(async (req) => {
  const requestId = crypto.randomUUID();
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ success: false, error: "Method not allowed." }, 405, requestId);
  try {
    const { user } = await authenticate(req);
    const context = await getAdminContext(user.id);
    const body = await req.json() as Record<string, unknown>;
    const action = safeText(body.action, "command_overview");
    let result: unknown;
    if (action === "command_overview") result = await commandOverview(context, body);
    else if (action === "users_list") result = await listUsers(context, body);
    else if (action === "user_update") result = await updateUser(context, body, requestId);
    else if (action === "user_create") result = await createUser(context, body, requestId);
    else if (action === "library_status") result = await libraryStatus(context);
    else if (action === "audit_list") result = await auditList(context, body);
    else return jsonResponse({ success: false, error: "Unsupported administrative action." }, 400, requestId);
    return jsonResponse(result, 200, requestId);
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500;
    return jsonResponse({
      success: false,
      error: error instanceof Error ? error.message : "The administrative request failed.",
      correlation_id: requestId,
    }, status, requestId);
  }
});
