import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import PptxGenJS from "npm:pptxgenjs@3.12.0";
import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from "npm:docx@9.5.1";
import { PDFDocument, StandardFonts, rgb } from "npm:pdf-lib@1.17.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "X-Correlation-ID",
};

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

function getRuntime() {
  return {
    supabaseUrl: Deno.env.get("SUPABASE_URL") || "",
    anonKey: Deno.env.get("SUPABASE_ANON_KEY") || "",
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    geminiApiKey: Deno.env.get("GEMINI_API_KEY") || "",
    geminiModel: Deno.env.get("GEMINI_MODEL") || "gemini-2.5-flash",
  };
}

async function authenticate(req: Request) {
  const runtime = getRuntime();
  const authorization = req.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ") || !runtime.supabaseUrl || !runtime.anonKey) {
    throw Object.assign(new Error("Authentication required."), { status: 401 });
  }
  const response = await fetch(`${runtime.supabaseUrl.replace(/\/$/, "")}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: runtime.anonKey },
  });
  if (!response.ok) throw Object.assign(new Error("Your session is invalid or expired."), { status: 401 });
  const user = await response.json();
  if (!user?.id) throw Object.assign(new Error("The authenticated user could not be verified."), { status: 401 });
  return user as { id: string; email?: string };
}

function serviceClient() {
  const runtime = getRuntime();
  if (!runtime.supabaseUrl || !runtime.serviceRoleKey) {
    throw new Error("The academic platform service is not configured.");
  }
  return createClient(runtime.supabaseUrl, runtime.serviceRoleKey);
}

async function audit(actorId: string, action: string, entityType: string, entityId = "", details = {}) {
  const client = serviceClient();
  await client.from("msofi_audit_logs").insert({
    actor_id: actorId,
    action,
    entity_type: entityType,
    entity_id: entityId || null,
    details,
  });
}

async function callGeminiJson(prompt: string) {
  const runtime = getRuntime();
  if (!runtime.geminiApiKey) throw new Error("Gemini is not configured for academic generation.");
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(runtime.geminiModel)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": runtime.geminiApiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.35,
        },
      }),
      signal: AbortSignal.timeout(45_000),
    },
  );
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error?.message || `Gemini generation failed (${response.status}).`);
  }
  const text = payload?.candidates?.[0]?.content?.parts
    ?.map((part: { text?: string }) => part.text || "")
    .join("") || "";
  if (!text.trim()) throw new Error("Gemini returned an empty generated response.");
  try {
    return JSON.parse(text);
  } catch {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || text;
    return JSON.parse(fenced);
  }
}

function safeText(value: unknown, fallback = "") {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 20_000) : fallback;
}

function normalizeStudyContent(data: Record<string, unknown>, type: string) {
  const title = safeText(data.title, "Msofi AI Study Set");
  if (type === "flashcards") {
    return {
      title,
      cards: Array.isArray(data.cards)
        ? data.cards.slice(0, 40).map((card: Record<string, unknown>) => ({
          question: safeText(card.question),
          answer: safeText(card.answer),
        })).filter((card: { question: string; answer: string }) => card.question && card.answer)
        : [],
    };
  }
  if (type === "quiz" || type === "exam") {
    return {
      title,
      questions: Array.isArray(data.questions)
        ? data.questions.slice(0, 50).map((question: Record<string, unknown>) => ({
          prompt: safeText(question.prompt),
          options: Array.isArray(question.options)
            ? question.options.slice(0, 6).map((option) => safeText(option))
            : [],
          answer: safeText(question.answer),
          explanation: safeText(question.explanation),
        })).filter((question: { prompt: string }) => question.prompt)
        : [],
    };
  }
  return { title, schedule: data.schedule || {}, topics: data.topics || [] };
}

async function generateStudySet(body: Record<string, unknown>, userId: string) {
  const type = ["flashcards", "quiz", "exam", "revision_plan"].includes(String(body.type))
    ? String(body.type)
    : "flashcards";
  const topic = safeText(body.topic, "Academic study topic");
  const level = safeText(body.level, "General");
  const count = Math.min(50, Math.max(3, Number(body.count) || 10));
  const prompt = `Create a JSON ${type} for "${topic}" at ${level} level.
Return only JSON. ${type === "flashcards"
    ? 'Use {"title":string,"cards":[{"question":string,"answer":string}]}.'
    : type === "revision_plan"
      ? 'Use {"title":string,"topics":[string],"schedule":{"week": [{"topic":string,"activity":string}]}}.'
      : 'Use {"title":string,"questions":[{"prompt":string,"options":[string],"answer":string,"explanation":string}]}.'}
Use accurate, educational, source-grounded wording. Do not invent citations. Generate ${count} items.`;
  const generated = await callGeminiJson(prompt);
  const content = normalizeStudyContent(generated as Record<string, unknown>, type);
  const client = serviceClient();
  const { data, error } = await client.from("msofi_study_sets").insert({
    user_id: userId,
    source_document_id: safeText(body.source_document_id) || null,
    title: content.title,
    study_type: type,
    content,
  }).select("id, title, study_type, content, created_at").single();
  if (error) throw new Error(`Unable to save the study set: ${error.message}`);
  await audit(userId, "study_generate", "study_set", data.id, { type, topic, level });
  return { success: true, study_set: data };
}

function wrapText(text: string, limit = 86) {
  const words = String(text || "").split(/\s+/);
  const lines: string[] = [];
  let current = "";
  words.forEach((word) => {
    if ((current + " " + word).trim().length > limit) {
      if (current) lines.push(current);
      current = word;
    } else current = (current + " " + word).trim();
  });
  if (current) lines.push(current);
  return lines;
}

async function createPptx(title: string, sections: Array<{ heading: string; bullets: string[] }>) {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = "Msofi AI";
  pptx.subject = title;
  pptx.title = title;
  const slide = pptx.addSlide();
  slide.background = { color: "F4F7FC" };
  slide.addText(title, { x: 0.8, y: 2.1, w: 11.7, h: 1.2, fontFace: "Arial", fontSize: 30, bold: true, color: "173C70", align: "center" });
  slide.addText("Created by Msofi AI", { x: 0.8, y: 4.2, w: 11.7, h: 0.5, fontSize: 14, color: "58708E", align: "center" });
  sections.forEach((section, index) => {
    const contentSlide = pptx.addSlide();
    contentSlide.background = { color: "FFFFFF" };
    contentSlide.addText(section.heading || `Section ${index + 1}`, { x: 0.8, y: 0.55, w: 11.7, h: 0.7, fontSize: 24, bold: true, color: "173C70" });
    contentSlide.addText(section.bullets.slice(0, 7).map((bullet) => ({ text: bullet, options: { bullet: true } })), {
      x: 1.1, y: 1.6, w: 10.8, h: 4.8, fontSize: 18, color: "263C5A", breakLine: true,
    });
  });
  return await pptx.write({ outputType: "arraybuffer" }) as ArrayBuffer;
}

async function createDocx(title: string, sections: Array<{ heading: string; bullets: string[] }>) {
  const children = [
    new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
    new Paragraph({ text: "Created by Msofi AI", spacing: { after: 300 } }),
  ];
  sections.forEach((section) => {
    children.push(new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 }));
    section.bullets.forEach((bullet) => children.push(new Paragraph({
      children: [new TextRun({ text: bullet })],
      bullet: { level: 0 },
    })));
  });
  const document = new Document({
    creator: "Msofi AI",
    title,
    sections: [{ children }],
  });
  return await Packer.toBuffer(document);
}

async function createPdf(title: string, sections: Array<{ heading: string; bullets: string[] }>) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([595, 842]);
  let y = 790;
  const drawText = (text: string, size: number, isBold = false) => {
    for (const line of wrapText(text, 82)) {
      if (y < 55) {
        page = pdf.addPage([595, 842]);
        y = 790;
      }
      page.drawText(line, { x: 55, y, size, font: isBold ? bold : font, color: rgb(0.15, 0.24, 0.35) });
      y -= size + 8;
    }
  };
  drawText(title, 24, true);
  y -= 12;
  sections.forEach((section) => {
    drawText(section.heading, 16, true);
    section.bullets.forEach((bullet) => drawText(`• ${bullet}`, 11));
    y -= 14;
  });
  return await pdf.save();
}

async function generateDocument(body: Record<string, unknown>, userId: string) {
  const format = ["pptx", "docx", "pdf"].includes(String(body.format))
    ? String(body.format)
    : "pdf";
  const topic = safeText(body.topic, "Academic report");
  const audience = safeText(body.audience, "Students");
  const count = Math.min(20, Math.max(3, Number(body.count) || 8));
  const generated = await callGeminiJson(
    `Create JSON for a ${format.toUpperCase()} about "${topic}" for ${audience}.
Return only {"title":string,"sections":[{"heading":string,"bullets":[string]}]}.
Create ${count} logically ordered sections. Keep each bullet concise and factual. Do not invent citations.`
  ) as { title?: string; sections?: Array<{ heading?: string; bullets?: string[] }> };
  const title = safeText(generated.title, topic);
  const sections = (Array.isArray(generated.sections) ? generated.sections : [])
    .slice(0, 20)
    .map((section) => ({
      heading: safeText(section.heading, "Section"),
      bullets: Array.isArray(section.bullets)
        ? section.bullets.slice(0, 8).map((bullet) => safeText(bullet)).filter(Boolean)
        : [],
    }));
  if (!sections.length) throw new Error("The generated document did not contain usable sections.");
  const bytes = format === "pptx"
    ? await createPptx(title, sections)
    : format === "docx"
      ? await createDocx(title, sections)
      : await createPdf(title, sections);
  const client = serviceClient();
  const documentId = crypto.randomUUID();
  const storagePath = `${userId}/${documentId}.${format}`;
  const mimeType = format === "pptx"
    ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    : format === "docx"
      ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      : "application/pdf";
  const { error: uploadError } = await client.storage.from("msofi-generated").upload(storagePath, bytes, {
    contentType: mimeType,
    upsert: false,
  });
  if (uploadError) throw new Error(`Unable to store the generated document: ${uploadError.message}`);
  const { data, error } = await client.from("msofi_generated_documents").insert({
    id: documentId,
    user_id: userId,
    title,
    format,
    mime_type: mimeType,
    storage_path: storagePath,
    metadata: { topic, audience, section_count: sections.length },
  }).select("id, title, format, mime_type, created_at").single();
  if (error) throw new Error(`Unable to register the generated document: ${error.message}`);
  await audit(userId, "document_generate", "generated_document", documentId, { format, topic });
  return { success: true, document: data };
}

serve(async (req) => {
  const requestId = crypto.randomUUID();
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ success: false, error: "Method not allowed." }, 405, requestId);
  try {
    const user = await authenticate(req);
    const body = await req.json() as Record<string, unknown>;
    const action = safeText(body.action, "workspace_list");
    const client = serviceClient();
    let result: unknown;

    if (action === "workspace_save") {
      const document = body.document as Record<string, unknown>;
      const { data, error } = await client.from("msofi_workspace_documents").upsert({
        user_id: user.id,
        source_document_id: safeText(document?.source_document_id) || null,
        title: safeText(document?.title, "Saved document"),
        source_type: safeText(document?.source_type, "library"),
        mime_type: safeText(document?.mime_type, "application/octet-stream"),
        file_name: safeText(document?.file_name) || null,
        metadata: document?.metadata || {},
      }, { onConflict: "user_id,source_document_id" }).select("*").single();
      if (error) throw new Error(`Unable to save the workspace document: ${error.message}`);
      await audit(user.id, "workspace_save", "workspace_document", data.id);
      result = { success: true, document: data };
    } else if (action === "workspace_list") {
      const [documents, notes, bookmarks, highlights, progress] = await Promise.all([
        client.from("msofi_workspace_documents").select("*").eq("user_id", user.id).order("updated_at", { ascending: false }).limit(100),
        client.from("msofi_personal_notes").select("*").eq("user_id", user.id).order("updated_at", { ascending: false }).limit(100),
        client.from("msofi_bookmarks").select("*").eq("user_id", user.id).order("created_at", { ascending: false }).limit(100),
        client.from("msofi_highlights").select("*").eq("user_id", user.id).order("created_at", { ascending: false }).limit(100),
        client.from("msofi_reading_progress").select("*").eq("user_id", user.id).order("last_read_at", { ascending: false }).limit(100),
      ]);
      for (const response of [documents, notes, bookmarks, highlights, progress]) {
        if (response.error) throw new Error(`Unable to load the workspace: ${response.error.message}`);
      }
      result = {
        success: true,
        documents: documents.data || [],
        notes: notes.data || [],
        bookmarks: bookmarks.data || [],
        highlights: highlights.data || [],
        progress: progress.data || [],
      };
    } else if (action === "workspace_delete") {
      const id = safeText(body.id);
      const { error } = await client.from("msofi_workspace_documents").delete().eq("id", id).eq("user_id", user.id);
      if (error) throw new Error(`Unable to remove the workspace document: ${error.message}`);
      await audit(user.id, "workspace_delete", "workspace_document", id);
      result = { success: true };
    } else if (action === "progress_upsert") {
      const { error } = await client.from("msofi_reading_progress").upsert({
        user_id: user.id,
        source_document_id: safeText(body.source_document_id),
        page_number: Math.max(1, Number(body.page_number) || 1),
        progress_percent: Math.min(100, Math.max(0, Number(body.progress_percent) || 0)),
        last_read_at: new Date().toISOString(),
      }, { onConflict: "user_id,source_document_id" });
      if (error) throw new Error(`Unable to save reading progress: ${error.message}`);
      result = { success: true };
    } else if (action === "bookmark_create") {
      const { data, error } = await client.from("msofi_bookmarks").insert({
        user_id: user.id,
        source_document_id: safeText(body.source_document_id),
        page_number: Math.max(1, Number(body.page_number) || 1),
        label: safeText(body.label),
        note: safeText(body.note),
      }).select("*").single();
      if (error) throw new Error(`Unable to create the bookmark: ${error.message}`);
      result = { success: true, bookmark: data };
    } else if (action === "highlight_create") {
      const { data, error } = await client.from("msofi_highlights").insert({
        user_id: user.id,
        source_document_id: safeText(body.source_document_id),
        page_number: Math.max(1, Number(body.page_number) || 1),
        selected_text: safeText(body.selected_text),
        note: safeText(body.note),
        color: safeText(body.color, "yellow"),
      }).select("*").single();
      if (error) throw new Error(`Unable to create the highlight: ${error.message}`);
      result = { success: true, highlight: data };
    } else if (action === "note_create") {
      const { data, error } = await client.from("msofi_personal_notes").insert({
        user_id: user.id,
        source_document_id: safeText(body.source_document_id) || null,
        title: safeText(body.title, "Personal note"),
        content: safeText(body.content),
      }).select("*").single();
      if (error) throw new Error(`Unable to create the note: ${error.message}`);
      result = { success: true, note: data };
    } else if (action === "collection_create") {
      const { data, error } = await client.from("msofi_collections").upsert({
        user_id: user.id,
        name: safeText(body.name, "My collection"),
        description: safeText(body.description),
      }, { onConflict: "user_id,name" }).select("*").single();
      if (error) throw new Error(`Unable to create the collection: ${error.message}`);
      result = { success: true, collection: data };
    } else if (action === "collection_list") {
      const { data, error } = await client.from("msofi_collections").select("*")
        .eq("user_id", user.id).order("updated_at", { ascending: false });
      if (error) throw new Error(`Unable to load collections: ${error.message}`);
      result = { success: true, collections: data || [] };
    } else if (action === "study_generate") {
      result = await generateStudySet(body, user.id);
    } else if (action === "quiz_submit") {
      const studySetId = safeText(body.study_set_id);
      const { data: studySet, error: studySetError } = await client.from("msofi_study_sets")
        .select("id, content").eq("id", studySetId).eq("user_id", user.id).maybeSingle();
      if (studySetError || !studySet) throw new Error("The study set was not found.");
      const answers = Array.isArray(body.answers) ? body.answers : [];
      const questions = Array.isArray(studySet.content?.questions) ? studySet.content.questions : [];
      const correct = questions.filter((question: { answer?: string }, index: number) =>
        safeText(answers[index]).toLowerCase() === safeText(question.answer).toLowerCase()
      ).length;
      const score = questions.length ? (correct / questions.length) * 100 : 0;
      const { data, error } = await client.from("msofi_quiz_attempts").insert({
        user_id: user.id,
        study_set_id: studySet.id,
        answers,
        score,
        details: {
          correct,
          total: questions.length,
          incorrect: questions.length - correct,
        },
      }).select("*").single();
      if (error) throw new Error(`Unable to save the quiz attempt: ${error.message}`);
      await audit(user.id, "quiz_submit", "quiz_attempt", data.id, { score, correct });
      result = { success: true, attempt: data };
    } else if (action === "revision_plan") {
      const topic = safeText(body.topic, "Academic revision");
      const generated = await callGeminiJson(
        `Create a realistic JSON revision plan for "${topic}" with exam date "${safeText(body.exam_date)}".
Return only {"title":string,"topics":[string],"schedule":{"days":[{"date":string,"topic":string,"duration_minutes":number,"activity":string}]}}.`
      ) as Record<string, unknown>;
      const { data, error } = await client.from("msofi_revision_plans").insert({
        user_id: user.id,
        subject: topic,
        exam_date: safeText(body.exam_date) || null,
        topics: generated.topics || [],
        schedule: generated.schedule || {},
      }).select("*").single();
      if (error) throw new Error(`Unable to save the revision plan: ${error.message}`);
      await audit(user.id, "revision_plan", "revision_plan", data.id, { topic });
      result = { success: true, plan: data };
    } else if (action === "create_document") {
      result = await generateDocument(body, user.id);
    } else if (action === "download_document") {
      const documentId = safeText(body.document_id);
      const { data, error } = await client.from("msofi_generated_documents")
        .select("title, format, mime_type, storage_path").eq("id", documentId).eq("user_id", user.id).maybeSingle();
      if (error || !data) throw new Error("The generated document was not found.");
      const { data: file, error: downloadError } = await client.storage.from("msofi-generated").download(data.storage_path);
      if (downloadError || !file) throw new Error("The generated document could not be retrieved.");
      const filename = `${data.title.replace(/[\\/:*?"<>|\r\n]/g, "_")}.${data.format}`;
      return new Response(file, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": data.mime_type,
          "Content-Disposition": `attachment; filename="${filename}"`,
          "X-Correlation-ID": requestId,
        },
      });
    } else if (action === "health") {
      result = { success: true, health: { reachable: true, generation: Boolean(getRuntime().geminiApiKey) } };
    } else {
      return jsonResponse({ success: false, error: "Unsupported platform action." }, 400, requestId);
    }
    return jsonResponse(result, 200, requestId);
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500;
    return jsonResponse({
      success: false,
      error: error instanceof Error ? error.message : "The academic platform request failed.",
      correlation_id: requestId,
    }, status, requestId);
  }
});
