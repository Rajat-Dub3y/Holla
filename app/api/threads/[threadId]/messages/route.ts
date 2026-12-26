import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { getAuthenticatedUserId } from "@/lib/auth";
import { consumeAnalyzeCredit, getCreditBalance, refundAnalyzeCredit } from "@/lib/credits";
import { db } from "@/lib/db";
import { threads, messages, userPersonas } from "@/lib/Schema";
import {
  runBetaPipeline,
  type BetaImage,
  type BetaPersona,
  type HistoryTurn,
} from "@/lib/beta/pipeline";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_TEXT = 6000;
const MAX_TOTAL_BASE64 = 4_000_000;
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp"];

type RequestBody = (
  | { type: "text"; content: string }
  | { type: "screenshot"; imageBase64: string; mimeType: string }
) & {
  /** Answer to a "quick check" question: re-run the same message with this hint. */
  hint?: string;
  /** Set together with `hint`: re-analyze this saved message instead of adding a new one. */
  herMessageId?: string;
  aboutMe?: string;
};

export async function POST(req: NextRequest, { params }: { params: { threadId: string } }) {
  const userId = await getAuthenticatedUserId(req);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { threadId } = params;
  const thread = await db.query.threads.findFirst({
    where: and(eq(threads.id, threadId), eq(threads.userId, userId)),
  });
  if (!thread) return NextResponse.json({ error: "Thread not found" }, { status: 404 });

  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  // ── Validate ──
  let text = "";
  let images: BetaImage[] = [];
  if (body.type === "screenshot") {
    if (!ALLOWED_MIME.includes(body.mimeType) || typeof body.imageBase64 !== "string") {
      return NextResponse.json({ error: "Please upload a JPG, PNG or WebP image." }, { status: 400 });
    }
    if (body.imageBase64.length > MAX_TOTAL_BASE64) {
      return NextResponse.json({ error: "That image is too large. Try cropping the screenshot." }, { status: 413 });
    }
    images = [{ mimeType: body.mimeType, data: body.imageBase64 }];
  } else {
    text = (body.content ?? "").slice(0, MAX_TEXT);
  }

  // Retry after a "quick check" question: reuse the saved message.
  let retryOf: typeof messages.$inferSelect | undefined;
  if (body.herMessageId) {
    retryOf = await db.query.messages.findFirst({
      where: and(eq(messages.id, body.herMessageId), eq(messages.threadId, threadId)),
    });
    if (!retryOf || retryOf.sender !== "match") {
      return NextResponse.json({ error: "Message not found" }, { status: 404 });
    }
    text = retryOf.content;
    images = [];
  }
  if (!text.trim() && images.length === 0) {
    return NextResponse.json({ error: "Empty message" }, { status: 400 });
  }

  // ── Credits (before spending a Gemini call) ──
  const creditCheck = await consumeAnalyzeCredit(userId);
  if (!creditCheck.allowed) {
    const balance = await getCreditBalance(userId);
    return NextResponse.json(
      { error: "no_credits", message: "Out of analyses for today.", dailyResetAt: balance?.dailyResetAt },
      { status: 402 },
    );
  }

  const hint = body.hint?.slice(0, 200);
  const aboutMe = (body.aboutMe ?? "").slice(0, 400);
  const firstMover = thread.whoOpened === "her" ? "she" : thread.whoOpened === "him" ? "me" : "auto";
  const wantsStream = (req.headers.get("accept") ?? "").includes("ndjson");

  /** Does the whole job. Throws after refunding the credit if the analysis fails. */
  const analyze = async (send?: (obj: unknown) => void) => {
    // History is read BEFORE her new message is saved.
    const prior = await db.query.messages.findMany({
      where: eq(messages.threadId, threadId),
      orderBy: asc(messages.createdAt),
    });
    const history: HistoryTurn[] = prior
      .filter((m) => (m.sender === "user" || m.sender === "match") && m.id !== retryOf?.id)
      .slice(-30)
      .map((m) => ({ sender: m.sender === "user" ? ("him" as const) : ("her" as const), text: m.content.slice(0, 1000) }));

    // Her message is saved first so it survives a Gemini failure.
    const herMessage =
      retryOf ??
      (
        await db
          .insert(messages)
          .values({ threadId, sender: "match", content: images.length > 0 ? "[screenshot]" : text })
          .returning()
      )[0];

    const personaPromise: Promise<BetaPersona | undefined> = (async () => {
      try {
        const row = await db.query.userPersonas.findFirst({ where: eq(userPersonas.userId, userId) });
        return row ? { vibes: row.vibeTags ?? [], commStyle: row.communicationStyle, focus: row.focusArea } : undefined;
      } catch {
        return undefined;
      }
    })();

    let result;
    try {
      result = await runBetaPipeline(
        {
          requestedMode: "reply",
          text,
          textFrom: "her",
          images,
          history,
          hint,
          firstMover,
          aboutMe,
          persona: personaPromise,
          gate: Promise.resolve(),
        },
        { onEvent: (e) => send?.(e) },
      );
    } catch (err) {
      console.error("[threads] analysis failed:", err);
      await refundAnalyzeCredit(userId);
      throw new Error("analysis_failed");
    }

    // A "quick check" question is not a finished analysis: give the credit back.
    if (result.clarify) await refundAnalyzeCredit(userId);

    // For screenshots, keep what the AI read as the message text.
    if (images.length > 0 && result.her_message && !retryOf) {
      await db.update(messages).set({ content: result.her_message }).where(eq(messages.id, herMessage.id));
      herMessage.content = result.her_message;
    }

    const [coachAnnotation] = await db
      .insert(messages)
      .values({
        threadId,
        sender: "coach_annotation",
        content: result.read || result.clarify?.question || "",
        metadata: {
          // Old keys, so existing screens keep working.
          insight: result.read,
          nextStepPrompt: result.next_move,
          // New keys.
          mode: result.mode,
          stage: result.stage,
          replies: result.replies,
          nextMove: result.next_move,
          modeNote: result.mode_note ?? null,
          styleLabel: result.style_label ?? null,
          clarify: result.clarify ?? null,
          contextRequest: result.context_request ?? null,
          herMessageId: herMessage.id,
        },
      })
      .returning();

    await db.update(threads).set({ lastActivityAt: new Date() }).where(eq(threads.id, threadId));
    return { herMessage, coachAnnotation };
  };

  // ── Response: streaming (Accept: application/x-ndjson) or plain JSON ──
  if (!wantsStream) {
    try {
      return NextResponse.json(await analyze());
    } catch {
      return NextResponse.json(
        { error: "analysis_failed", message: "The coach couldn't read that one. Your credit was not used. Try again." },
        { status: 502 },
      );
    }
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
      try {
        const out = await analyze((e) => {
          const ev = e as { type?: string };
          if (ev?.type === "understood" || ev?.type === "read") send(e);
        });
        send({ type: "final", ...out });
      } catch {
        send({ type: "error", error: "The coach couldn't read that one. Your credit was not used. Try again." });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}