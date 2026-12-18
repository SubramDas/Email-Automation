import { createTrackedCustomOriginalDraft } from "./google";
import { secretMatches, sendTelegramMessage } from "./telegram";
import type { Env, RequestDetails } from "./types";

interface CreateDraftPayload {
  recipient?: string;
  name?: string;
  company?: string;
  job_title?: string;
  job_id?: string;
  subject?: string;
  body?: string;
  resume_base64?: string;
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Handle POST /api/drafts to create a tracked Gmail draft with a custom PDF resume. */
export async function handleCreateDraftApi(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!env.API_BEARER_TOKEN) {
    return Response.json(
      { error: "API_BEARER_TOKEN is not configured" },
      { status: 503 },
    );
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!secretMatches(env.API_BEARER_TOKEN, token)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  let payload: CreateDraftPayload;
  try {
    payload = (await request.json()) as CreateDraftPayload;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const recipient = payload.recipient?.trim();
  const subject = payload.subject?.trim();
  const body = payload.body?.trim();
  if (!recipient || !subject || !body) {
    return Response.json(
      { error: "recipient, subject, and body are required" },
      { status: 400 },
    );
  }

  let customResume: { name: string; mimeType: string; bytes: Uint8Array } | undefined;
  const resumeBase64 = payload.resume_base64?.trim();
  if (resumeBase64) {
    try {
      customResume = {
        name: "resume.pdf",
        mimeType: "application/pdf",
        bytes: decodeBase64Bytes(resumeBase64),
      };
    } catch {
      return Response.json({ error: "Invalid resume_base64" }, { status: 400 });
    }
  }

  const trackingId = crypto.randomUUID();
  const details: RequestDetails = {
    email: recipient,
    name: payload.name?.trim() || "",
    company: payload.company?.trim() || "",
    job_title: payload.job_title?.trim() || "",
    job_id: payload.job_id?.trim() || "",
    custom_subject: "1",
  };

  let created: { draftId: string; threadId: string; historyCursor: string };
  try {
    created = await createTrackedCustomOriginalDraft(
      env,
      recipient,
      subject,
      body,
      trackingId,
      customResume,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Draft creation failed.";
    return Response.json({ error: message }, { status: 502 });
  }

  const now = Math.floor(Date.now() / 1000);
  const testMode = /^(1|true|yes)$/i.test(env.FOLLOWUP_TEST_MODE ?? "");
  const chatId = env.ALLOWED_TELEGRAM_USER_ID?.trim() || "";

  await env.DB.prepare(
    `INSERT INTO followups
      (id, chat_id, details_json, created_at, state, test_mode, original_draft_id, history_cursor, thread_id, updated_at, resume_base64)
     VALUES (?, ?, ?, ?, 'awaiting_original_sent', ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      trackingId,
      chatId,
      JSON.stringify(details),
      now,
      testMode ? 1 : 0,
      created.draftId,
      created.historyCursor,
      created.threadId,
      now,
      resumeBase64 || null,
    )
    .run();

  if (chatId) {
    await sendTelegramMessage(
      env,
      chatId,
      `Gmail draft created from ai-job-search.\nTo: ${recipient}\nSubject: ${subject}\nDraft ID: ${created.draftId}\n\nPlease review and send it in Gmail to start the 3/5/7-day follow-up pipeline.`,
    ).catch(() => undefined);
  }

  return Response.json(
    {
      ok: true,
      id: trackingId,
      draftId: created.draftId,
      threadId: created.threadId,
    },
    { status: 201 },
  );
}
