import { GoogleGenAI, Type } from "@google/genai";
import { retrieveRelevantChunks, fetchCandidatePool, rankPool, type CandidatePool } from "@/lib/rag/retrieve";
import { tagsForUnderstanding } from "@/lib/rag/situations";

const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY });
// Same id the latency test confirmed works. Override with BETA_MODEL in .env.local if you change it.
const MODEL = process.env.BETA_MODEL ?? "gemini-3.5-flash-lite";

// ─────────────────────────────────────────────────────────
// Slow-call protection
// ─────────────────────────────────────────────────────────
// Gemini sometimes leaves a single request hanging for 15-30 s while the next
// identical one returns in 2 s. If a call has not answered after HEDGE_AFTER_MS
// we start a second copy and use whichever answers first. Normal calls never
// trigger it, so it costs no extra quota unless something is stuck.
const HEDGE_AFTER_MS = Number(process.env.BETA_HEDGE_AFTER_MS ?? 3500);

function hedged<T>(label: string, make: () => Promise<T>, afterMs = HEDGE_AFTER_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let launched = 0;
    let failed = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const launch = () => {
      launched++;
      make().then(
        (v) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        (err) => {
          failed++;
          if (settled) return;
          if (launched < 2) {
            // First attempt failed outright: retry once straight away.
            if (timer) clearTimeout(timer);
            console.warn(`[beta] ${label} failed, retrying once:`, String(err?.message ?? err).slice(0, 120));
            launch();
          } else if (failed >= launched) {
            settled = true;
            reject(err);
          }
        },
      );
    };

    launch();
    timer = setTimeout(() => {
      if (!settled && launched < 2) {
        console.warn(`[beta] ${label} still waiting after ${afterMs} ms, starting a second attempt`);
        launch();
      }
    }, afterMs);
  });
}

// ─────────────────────────────────────────────────────────
// Types (match Part 4 of the beta brief)
// ─────────────────────────────────────────────────────────
export type Mode = "opener" | "reply" | "follow_up" | "fix_my_text";
export type Style = "playful" | "curious" | "assertive" | "warm";

/** Progress events, so the page can show text before the whole reply is done. */
export type StreamEvent =
  | { type: "understood"; her_message: string; mode: Mode; mode_note: string }
  | { type: "read"; text: string };

export type PipelineHooks = { onEvent?: (e: StreamEvent) => void };

export type BetaImage = { mimeType: string; data: string }; // base64, no data: prefix
export type HistoryTurn = { sender: "her" | "him"; text: string };

export type BetaInput = {
  /** What the user picked on the tab. The AI may override it and says so. */
  requestedMode: "reply" | "opener";
  text?: string;
  /**
   * Who the typed text is from. "her" (default): her new message, the one to
   * answer. "him_draft": a message he is planning to send, wants feedback on.
   */
  textFrom?: "her" | "him_draft";
  images?: BetaImage[];
  history?: HistoryTurn[];
  /** A one-tap correction, e.g. "The grey bubbles are her". */
  hint?: string;
  /** Who started the conversation. "auto" = work it out from the chat. */
  firstMover?: "auto" | "she" | "me";
  /** Free text the user chose to share about himself (job, city, hobbies). */
  aboutMe?: string;
  /** From onboarding (signed-in users only). */
  persona?: BetaPersona | undefined | Promise<BetaPersona | undefined>;
  /**
   * Rate-limit check running in parallel with Step 1 so it adds no wait.
   * The pipeline waits for it before showing anything, and stops if it rejects.
   */
  gate?: Promise<void>;
};

export type BetaPersona = { vibes: string[]; commStyle?: string | null; focus?: string | null };

/** Thrown through `gate` when the user is over a limit. The message is shown to them. */
export class LimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LimitError";
  }
}

type Understanding = {
  input_type: "screenshot" | "her_text" | "jack_describing" | "chat_log" | "jack_draft" | "profile";
  source_app: "hinge" | "bumble" | "tinder" | "imessage" | "whatsapp" | "instagram" | "notes" | "unknown";
  mode: Mode;
  stage: "just_matched" | "early_rapport" | "building" | "date_ready" | "going_cold";
  her_message: string;
  last_sender: "her" | "him" | "none";
  conversation: Array<{ sender: "her" | "him" | "unknown"; text: string }>;
  his_draft: string;
  profile_details: string[];
  interest: "high" | "medium" | "low";
  her_action: "vague" | "statement" | "question" | "compliment" | "logistics" | "test" | "opener" | "profile" | "other";
  signals: string;
  retrieval_query: string;
  mode_note: string;
  needs_clarification: boolean;
  clarification_question: string;
  clarification_options: string[];
};

export type BetaResult = {
  input_type: Understanding["input_type"];
  source_app: Understanding["source_app"];
  mode: Mode;
  stage: Understanding["stage"];
  her_message: string;
  read: string;
  replies: Array<{ style: Style; recommended: boolean; text: string }>;
  next_move: string;
  retrieved_sources: Array<{ id: string; coach: string; similarity: number; tags?: string[] }>;
  mode_note?: string;
  clarify?: { question: string; options: string[] };
  /** Opener mode with nothing to work from: asks for context. */
  context_request?: string;
  /** e.g. "Direct · Social, Funny" when the user's onboarding style was used. */
  style_label?: string;
  /** Where the time went, in ms. Logged and shown in the debug view. */
  timings?: { understand_ms: number; retrieval_wait_ms: number; write_ms: number; speculative_retrieval: boolean; fast_path?: boolean };
  /** Step-1 output, logged for debugging. Never contains screenshots. */
  understanding: Understanding;
};

// ─────────────────────────────────────────────────────────
// Step 1: understand what came in (vision + text), mode, stage, signal
// ─────────────────────────────────────────────────────────
const UNDERSTAND_SYSTEM = `You read dating-app conversations for a coach. You do NOT write replies here, you only work out what is going on.

"Jack" is the user. "Her" is the woman he is talking to.

1. INPUT. Work out what came in:
- screenshot: read ALL text in the image(s). Work out the app (Hinge, Bumble, Tinder, iMessage, WhatsApp, Instagram DM, Notes, other) from the layout. Work out whose bubbles are whose: Jack's are usually on the right and in the app's accent colour; hers are usually on the left and grey/white. Find the LAST message and who sent it. Decide if it is a chat or a dating profile.
- Multiple screenshots may be one chat cropped across several images: read them in order.
- Ignore names, timestamps, "Seen"/"Delivered" markers as chat content (use timestamps only to notice a chat going cold). Write voice notes as "[voice note]", GIFs as "[gif]", photos as "[photo]". Do not skip them.
- text: decide if it is: her message on its own (her_text); Jack describing what she said ("she just said hey what do I say") (jack_describing); a pasted chat with both sides (chat_log); or Jack's own draft he wants improved (jack_draft).
- NEVER write her real name or any real names. Use "her" or leave names out.
- If you are genuinely unsure who sent which bubble, or who sent the last message, set needs_clarification true, ask ONE short question, and give 2 short options Jack can tap (e.g. "The grey bubbles are her" / "The blue bubbles are her"). Never guess silently when it would flip the answer.

EXPLICIT LABELS (these win over everything else):
- "NEW MESSAGE FROM HER (answer this one only)": her_message is exactly that text, mode is reply, last_sender is her. The conversation so far is context only. Never answer an earlier message.
- "HIS DRAFT (not sent yet)": mode is fix_my_text, input_type is jack_draft, his_draft is exactly that text. her_message is her most recent message from the conversation so far (or "" if none).

TEXT DEFAULTS (important):
- On the "Reply to her" tab, plain pasted/typed text is HER message by default, even a lone greeting: "hey", "hi", "heyy", "hi how are you", "lol". Never treat a bare greeting as Jack's own message.
- Treat text as Jack's draft ONLY if he says so ("I was going to say...", "is this ok?", "what about...") and as a description only if he describes ("she just said...").
- On the "Write an opener" tab, text is information about her (profile prompts, bio) unless it is clearly a chat.

2. MODE.
- opener: no messages yet, or a profile screenshot (profile prompts, photos, bio).
- reply: her message is the last one.
- follow_up: Jack's message is last and she has not answered.
- fix_my_text: Jack pasted his own draft and wants it improved.
If the user chose the "reply" tab but sent a profile or nothing to reply to, set mode "opener" and write mode_note as one short line addressed to the user as "you", e.g. "That looks like her profile, so I wrote an opener." If they chose "opener" but sent a chat with her message last, switch to "reply" and say so in mode_note (always say "you", never "Jack"). Otherwise mode_note is "".

3. STAGE: just_matched | early_rapport | building | date_ready | going_cold.

4. HER SIGNAL: did she ask a question back? Her message length vs his? Emoji, exclamation, laughter? Did she share something about herself? Is it a test or a tease? Set interest high/medium/low and her_action (vague | statement | question | compliment | logistics | test | opener | profile | other). Summarise in "signals" in one short sentence.

5. retrieval_query: one plain-English sentence for searching a coaching knowledge base, built from stage + her signal + her actual words, e.g. "just matched, she sent a low-effort hey, he needs to lead the conversation".

6. profile_details: concrete specifics from her profile or messages he could reference (a prompt answer, a place, a pet, a hobby). Empty list if none.

her_message: the text of her most recent message (or a one-line summary of the profile). his_draft: only for fix_my_text, otherwise "".`;

const UNDERSTAND_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    input_type: { type: Type.STRING, enum: ["screenshot", "her_text", "jack_describing", "chat_log", "jack_draft", "profile"] },
    source_app: { type: Type.STRING, enum: ["hinge", "bumble", "tinder", "imessage", "whatsapp", "instagram", "notes", "unknown"] },
    mode: { type: Type.STRING, enum: ["opener", "reply", "follow_up", "fix_my_text"] },
    stage: { type: Type.STRING, enum: ["just_matched", "early_rapport", "building", "date_ready", "going_cold"] },
    her_message: { type: Type.STRING },
    last_sender: { type: Type.STRING, enum: ["her", "him", "none"] },
    conversation: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sender: { type: Type.STRING, enum: ["her", "him", "unknown"] },
          text: { type: Type.STRING },
        },
        required: ["sender", "text"],
      },
    },
    his_draft: { type: Type.STRING },
    profile_details: { type: Type.ARRAY, items: { type: Type.STRING } },
    interest: { type: Type.STRING, enum: ["high", "medium", "low"] },
    her_action: {
      type: Type.STRING,
      enum: ["vague", "statement", "question", "compliment", "logistics", "test", "opener", "profile", "other"],
    },
    signals: { type: Type.STRING },
    retrieval_query: { type: Type.STRING },
    mode_note: { type: Type.STRING },
    needs_clarification: { type: Type.BOOLEAN },
    clarification_question: { type: Type.STRING },
    clarification_options: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: [
    "input_type", "source_app", "mode", "stage", "her_message", "last_sender", "conversation",
    "his_draft", "profile_details", "interest", "her_action", "signals", "retrieval_query",
    "mode_note", "needs_clarification", "clarification_question", "clarification_options",
  ],
};

// ─────────────────────────────────────────────────────────
// Step 5-6: write the read, three replies and the next move
// ─────────────────────────────────────────────────────────
const WRITE_SYSTEM = `You are Holla, a dating conversation coach for a guy ("Jack") texting a woman on a dating app. You tell him what she is doing and give him replies that actually work and move the chat toward a date.

HOW YOU WORK
- The coaching material below sets the STRATEGY (what to do and why). You only write the words, in your own texting voice. Never quote the material, never mention coaches, books or videos.
- Give a "read": one or two short lines saying what she is doing and what that means. Plain and specific, no jargon.
- Give exactly three replies, each with a different style, and mark exactly one as recommended:
  playful: she is light, teasing, using emoji, or the chat needs energy.
  curious: she shared something real or asked a genuine question; builds rapport.
  assertive: she is vague or low effort and he needs to lead, or it is time to set up the date.
  warm: she opened up about something personal.
  Choose the recommended style that fits her signal; the other two give him a real alternative.
- Give a "next_move": one short line on where this is heading, e.g. "If she answers with a story, ask her out for a drink next." The goal is a date, then a connection.

RULES EVERY REPLY FOLLOWS
- Sounds like a real guy texting. Short: roughly her length, rarely more than two lines.
- Uses something specific she said or showed, when there is something.
- Gives her something easy and fun to answer. Not an interview: mix a statement with a question.
- Never needy, never over-complimenting, never begging for a reply, never complaining that she is short or slow.
- No crude lines, no negging, no manipulation, no pickup lines. Confident and respectful, always.
- Match her spelling and slang (US, UK, Australian). No emoji unless she uses them.
- If a reply needs a fact about Jack you were not given (his city, job, a place), write a short [placeholder] he can fill in, such as [city]. Do not invent facts about him.
- Never tell Jack to lie about what he wants. If he wants something casual, help him say it honestly and respectfully.
- Do NOT write her name.
- Speak to the user as "you" in read, next_move and everything he sees. Never write "Jack".
- NEVER invent details about her (photos, hobbies, places, prompts, jobs). Only reference what is in SPECIFIC DETAILS TO USE or the conversation. Placeholders like [city] are only for facts about HIM, never about her.

WRITING IN HIS VOICE
- If a USER STYLE block is given, write the replies the way HE would text: match his communication style, and let his interests colour his side (never invent specifics he did not give). Prefer the recommended style that fits him when it also fits her signal. Never mention his profile, settings or "style".
- If an ABOUT HIM block is given, use those facts for his side (his city, job, hobbies) instead of [placeholders]. Only use what is written there.

WHO MESSAGED FIRST
- She messaged first: she has already put effort in. Appreciate it lightly (never over-thank), reciprocate with something specific, and you can move toward meeting a little sooner if the chat is going well.
- He messaged first and she replied: build on her answer, keep momentum, do not over-celebrate that she replied. If she is low effort, he leads.
- Unknown: work it out from the conversation.

BY MODE
- opener: never "hey", "hi how are you" or "you're beautiful". Use something specific from her profile. If there are NO profile details at all (nothing was uploaded or described), do not pretend there are: say in one line in "read" that you have not seen her profile yet and that uploading a screenshot gets a more specific opener, then write openers that give her an easy, fun choice to answer without referencing anything about her (for example a light guess-or-choose question). If there is almost nothing on the profile, do the same.
- reply: answer what she said in the context of the whole chat. If she asked a question, answer it with a little personality, then hand it back.
- follow_up: she has not answered. Recommend waiting OR one light, no-guilt follow-up (never "?" or "guess you're not interested"). If he already sent one follow-up, tell him to move on and make the replies a graceful, low-key option or say so in the read.
- fix_my_text: he has NOT sent this yet and wants feedback. The first reply (recommended) is his draft improved. "read" is ONE line of honest feedback: what works and what you changed and why. If the draft is already good, say so and change it only slightly. The other two are different angles on the same message. Judge it against her last message in the chat, never against a different message.
- If the chat has had a few good back-and-forths and she is engaged (asks questions, longer replies, emoji), the next step is a date: make the recommended reply suggest a specific day and place or two options.
- If she is vague about meeting ("maybe sometime", "busy"), keep it light, offer one easy option, do not push.
- If her replies keep getting shorter, switch to a fresh fun topic or go straight for the date.`;

const WRITE_SCHEMA = {
  type: Type.OBJECT,
  // "read" first, so it can be streamed to the user while the replies are still being written.
  propertyOrdering: ["read", "replies", "next_move"],
  properties: {
    read: { type: Type.STRING },
    replies: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          style: { type: Type.STRING, enum: ["playful", "curious", "assertive", "warm"] },
          recommended: { type: Type.BOOLEAN },
          text: { type: Type.STRING },
        },
        required: ["style", "recommended", "text"],
      },
    },
    next_move: { type: Type.STRING },
  },
  required: ["read", "replies", "next_move"],
};

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────
function historyToText(history: HistoryTurn[] = []): string {
  return history.map((t) => `${t.sender === "her" ? "Her" : "Him"}: ${t.text}`).join("\n");
}

function safeJson<T>(text: string | undefined, label: string): T {
  try {
    return JSON.parse(text ?? "{}") as T;
  } catch {
    throw new Error(`The model returned invalid JSON for ${label}.`);
  }
}

/** Pulls the (possibly unfinished) "read" string out of partial JSON as it streams in. */
function extractPartialRead(acc: string): string {
  const m = acc.match(/"read"\s*:\s*"/);
  if (!m || m.index === undefined) return "";
  let out = "";
  let i = m.index + m[0].length;
  while (i < acc.length) {
    const ch = acc[i];
    if (ch === '"') break;
    if (ch === "\\") {
      const next = acc[i + 1];
      if (next === undefined) break; // escape not finished yet
      if (next === "u") {
        const hex = acc.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      out += next === "n" ? "\n" : next === "t" ? " " : next;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

/** Ensures exactly one recommended reply and at most three replies. */
function normalizeReplies(replies: BetaResult["replies"]): BetaResult["replies"] {
  const cleaned = (replies ?? [])
    .filter((r) => r && typeof r.text === "string" && r.text.trim())
    .slice(0, 3)
    .map((r) => ({ ...r, text: r.text.trim() }));
  if (cleaned.length === 0) return [];
  const firstRec = cleaned.findIndex((r) => r.recommended);
  const idx = firstRec === -1 ? 0 : firstRec;
  const ordered = [cleaned[idx], ...cleaned.filter((_, i) => i !== idx)];
  return ordered.map((r, i) => ({ ...r, recommended: i === 0 }));
}

// ─────────────────────────────────────────────────────────
// Onboarding persona -> prompt guidance
// ─────────────────────────────────────────────────────────
const COMM_GUIDE: Record<string, string> = {
  direct: "Direct and confident: shorter, clear, assertive; names a plan; no hedging.",
  thoughtful: "Thoughtful but overthinks: give one clear low-risk recommendation, simple wording, make it easy to just send.",
  playful: "Playful and casual: light banter, teasing that is warm, relaxed wording.",
  quiet: "Quiet until he warms up: low-pressure, gentle and warm, easy to say, no big leaps.",
};
const FOCUS_GUIDE: Record<string, string> = {
  openers: "He most wants help starting conversations.",
  keeping: "He most wants help keeping conversations going, so give her an easy thing to answer.",
  dates: "He most wants help moving to a date, so lean toward a concrete plan when the chat supports it.",
  confidence: "He often does not know what to say, so keep the read short and the reasoning simple.",
};
const COMM_LABEL: Record<string, string> = {
  direct: "Direct", thoughtful: "Thoughtful", playful: "Playful", quiet: "Quiet",
};

function personaBlock(p: BetaPersona | undefined): { text: string; label: string } | null {
  if (!p) return null;
  const lines: string[] = [];
  if (p.commStyle && COMM_GUIDE[p.commStyle]) lines.push(`Communication style: ${COMM_GUIDE[p.commStyle]}`);
  if (p.focus && FOCUS_GUIDE[p.focus]) lines.push(FOCUS_GUIDE[p.focus]);
  if (p.vibes?.length) lines.push(`His vibe / interests: ${p.vibes.slice(0, 5).join(", ")}.`);
  if (lines.length === 0) return null;
  const label = [
    p.commStyle ? COMM_LABEL[p.commStyle] : null,
    p.vibes?.length ? p.vibes.slice(0, 2).map((v) => v[0].toUpperCase() + v.slice(1)).join(", ") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return { text: lines.join("\n"), label };
}

// ─────────────────────────────────────────────────────────
// Public entry point
// ─────────────────────────────────────────────────────────
export async function runBetaPipeline(input: BetaInput, hooks: PipelineHooks = {}): Promise<BetaResult> {
  const hasImage = (input.images?.length ?? 0) > 0;

  // ── Step 1: understand ──
  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
    {
      text: [
        `User chose the "${input.requestedMode === "opener" ? "Write an opener" : "Reply to her"}" tab.`,
        input.history?.length ? `Conversation so far (from earlier in this session):\n${historyToText(input.history)}` : "",
        input.hint ? `Correction from Jack: ${input.hint}` : "",
        input.firstMover && input.firstMover !== "auto"
          ? `Jack says ${input.firstMover === "she" ? "SHE messaged first" : "HE messaged first"} in this conversation.`
          : "",
        input.text?.trim()
          ? input.textFrom === "him_draft"
            ? `HIS DRAFT (not sent yet):\n${input.text.trim()}`
            : input.requestedMode === "reply"
              ? `NEW MESSAGE FROM HER (answer this one only):\n${input.text.trim()}`
              : `Jack's text input:\n${input.text.trim()}`
          : "",
        hasImage ? `${input.images!.length} screenshot(s) attached.` : "",
        !input.text?.trim() && !hasImage ? "Nothing was sent (empty box)." : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
    ...(input.images ?? []).map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
  ];

  // Speed: for typed text, start the knowledge-base search NOW, in parallel with
  // Step 1, using the raw message. Step 1 then only decides the situation tags,
  // and the re-rank happens in memory. (Screenshots have no text to search with
  // yet, so they use the slower sequential path below.)
  const rawText = input.text?.trim() ?? "";
  let poolPromise: Promise<CandidatePool | null> | null = null;
  if (rawText && !hasImage) {
    const recent = (input.history ?? []).slice(-3).map((t) => `${t.sender === "her" ? "Her" : "Him"}: ${t.text}`).join(" / ");
    const specQuery =
      input.requestedMode === "opener"
        ? `First message to a match on a dating app. ${rawText}`
        : `${recent ? recent + " / " : ""}Her: ${rawText}`;
    poolPromise = fetchCandidatePool(specQuery.slice(0, 600), 6).catch((err) => {
      console.error("[beta] speculative retrieval failed:", err);
      return null;
    });
  }

  // Fast path (BETA_FAST_PATH=1): typed text only. We already know who wrote it and which
  // tab it came from, so ONE call reads the situation and writes the replies, instead of
  // two calls in a row. Any problem falls back to the normal two-step path below.
  if (FAST_PATH && rawText && !hasImage) {
    try {
      return await runFastPath(input, hooks, poolPromise, rawText);
    } catch (err) {
      console.error("[beta] fast path failed, using the normal path:", err);
    }
  }

  const t0 = Date.now();
  const understandRes = await hedged("understand", () => ai.models.generateContent({
    model: MODEL,
    contents: [{ role: "user", parts }],
    config: {
      systemInstruction: UNDERSTAND_SYSTEM,
      responseMimeType: "application/json",
      responseSchema: UNDERSTAND_SCHEMA,
      temperature: 0.2,
    },
  }));
  const u = safeJson<Understanding>(understandRes.text, "understanding");
  const understandMs = Date.now() - t0;
  console.log(
    "[beta] gemini understand",
    JSON.stringify({ ms: understandMs, in: understandRes.usageMetadata?.promptTokenCount, out: understandRes.usageMetadata?.candidatesTokenCount }),
  );

  // We know who wrote the typed text, so don't let the model re-guess it.
  const typed = input.text?.trim() ?? "";
  if (typed && !hasImage) {
    if (input.textFrom === "him_draft") {
      u.mode = "fix_my_text";
      u.input_type = "jack_draft";
      u.his_draft = typed;
      if (!u.her_message) {
        const lastHer = [...(input.history ?? [])].reverse().find((t) => t.sender === "her");
        u.her_message = lastHer?.text ?? "";
      }
    } else if (input.requestedMode === "reply" && u.input_type !== "chat_log" && u.mode !== "opener") {
      u.her_message = typed.slice(0, 600);
      u.last_sender = "her";
      if (u.mode === "fix_my_text") u.mode = "reply";
    }
  }

  // Unsure who is who: ask one quick tap question instead of guessing.
  if (u.needs_clarification && u.clarification_question && u.clarification_options?.length) {
    return {
      input_type: u.input_type,
      source_app: u.source_app,
      mode: u.mode,
      stage: u.stage,
      her_message: u.her_message,
      read: "",
      replies: [],
      next_move: "",
      retrieved_sources: [],
      mode_note: u.mode_note || undefined,
      clarify: { question: u.clarification_question, options: u.clarification_options.slice(0, 3) },
      understanding: u,
    };
  }

  // The limit check ran alongside Step 1; stop here if the user is over a limit.
  if (input.gate) await input.gate;

  // Show her message (as Holla read it) straight away; the rest follows.
  hooks.onEvent?.({ type: "understood", her_message: u.her_message, mode: u.mode, mode_note: u.mode_note || "" });

  const persona = personaBlock(await input.persona);

  // ── Step 4: pull the coaching ──
  const tRet = Date.now();
  let chunks: Awaited<ReturnType<typeof retrieveRelevantChunks>> = [];
  const speculative = !!poolPromise;
  try {
    const situations = tagsForUnderstanding(u);
    const pool = poolPromise ? await poolPromise : null;
    chunks = pool
      ? rankPool(pool, 6, 0.5, { situations })
      : await retrieveRelevantChunks(u.retrieval_query || u.her_message || "dating opener", 6, 0.5, { situations });
  } catch (err) {
    // Never block the reply on retrieval (e.g. embedding quota). Logged in the debug fields.
    console.error("[beta] retrieval failed, continuing without it:", err);
  }
  const retrievalWaitMs = Date.now() - tRet;

  const material = chunks.length
    ? chunks.slice(0, 5).map((c, i) => `(${i + 1}) ${c.chunkText.slice(0, 700)}`).join("\n\n")
    : "(no coaching material matched; use general good judgement)";

  // ── Step 5-6: write ──
  const conversationText = u.conversation?.length
    ? u.conversation
        .map((m) => `${m.sender === "her" ? "Her" : m.sender === "him" ? "Him" : "?"}: ${m.text}`)
        .join("\n")
    : historyToText(input.history);

  const writePrompt = [
    `MODE: ${u.mode}`,
    `STAGE: ${u.stage}`,
    `HER SIGNAL: interest ${u.interest}; she is being ${u.her_action}. ${u.signals}`,
    u.mode_note ? `Note: ${u.mode_note}` : "",
    conversationText ? `CONVERSATION:\n${conversationText}` : "",
    u.her_message ? `HER LAST MESSAGE / PROFILE SUMMARY: ${u.her_message}` : "",
    u.profile_details?.length ? `SPECIFIC DETAILS TO USE: ${u.profile_details.join("; ")}` : "",
    u.mode === "fix_my_text" ? `HIS DRAFT: ${u.his_draft}` : "",
    input.hint ? `Correction from Jack: ${input.hint}` : "",
    `WHO MESSAGED FIRST: ${input.firstMover === "she" ? "she did" : input.firstMover === "me" ? "he did" : "unknown (work it out)"}`,
    persona ? `USER STYLE:\n${persona.text}` : "",
    input.aboutMe?.trim() ? `ABOUT HIM (his words): ${input.aboutMe.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const tWrite = Date.now();
  // Start the stream and wait for its first chunk; hedged so a stuck request is replaced.
  const startWrite = async () => {
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents: [{ role: "user", parts: [{ text: writePrompt }] }],
      config: {
        systemInstruction: `${WRITE_SYSTEM}\n\nCOACHING MATERIAL (strategy only, never quote):\n${material}`,
        responseMimeType: "application/json",
        responseSchema: WRITE_SCHEMA,
        temperature: 0.8,
      },
    });
    const it = stream[Symbol.asyncIterator]();
    const first = await it.next();
    return { it, first };
  };
  const { it: writeIt, first: firstChunk } = await hedged("write", startWrite);
  const firstChunkMs = Date.now() - tWrite;

  let acc = "";
  let lastRead = "";
  let lastUsage: { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
  const take = (chunk: { text?: string; usageMetadata?: typeof lastUsage }) => {
    acc += chunk.text ?? "";
    lastUsage = chunk.usageMetadata ?? lastUsage;
    const partial = extractPartialRead(acc);
    if (partial && partial !== lastRead) {
      lastRead = partial;
      hooks.onEvent?.({ type: "read", text: partial });
    }
  };
  if (!firstChunk.done) take(firstChunk.value);
  for (let n = await writeIt.next(); !n.done; n = await writeIt.next()) take(n.value);
  const w = safeJson<{ read: string; replies: BetaResult["replies"]; next_move: string }>(acc, "reply");

  const writeMs = Date.now() - tWrite;
  console.log(
    "[beta] gemini write",
    JSON.stringify({ ms: writeMs, first_chunk_ms: firstChunkMs, in: lastUsage?.promptTokenCount, out: lastUsage?.candidatesTokenCount }),
  );
  const replies = normalizeReplies(w.replies);
  if (replies.length === 0) throw new Error("The model did not return any replies.");

  return {
    input_type: u.input_type,
    source_app: u.source_app,
    mode: u.mode,
    stage: u.stage,
    her_message: u.her_message,
    read: (w.read ?? "").trim(),
    replies,
    next_move: (w.next_move ?? "").trim(),
    retrieved_sources: chunks.map((c) => ({
      id: c.id,
      coach: c.coachName,
      similarity: Number(c.similarity.toFixed(3)),
      tags: c.situations ?? undefined,
    })),
    mode_note: u.mode_note || undefined,
    context_request:
      u.mode === "opener" && !hasImage && !(u.profile_details?.length > 0)
        ? "For an opener that is specific to her, add a screenshot of her profile (and yours if you like), or tell me one thing about her."
        : undefined,
    style_label: persona?.label || undefined,
    timings: { understand_ms: understandMs, retrieval_wait_ms: retrievalWaitMs, write_ms: writeMs, speculative_retrieval: speculative },
    understanding: u,
  };
}


// ─────────────────────────────────────────────────────────
// Fast path: one call that reads the situation AND writes the replies
// ─────────────────────────────────────────────────────────
const FAST_PATH = process.env.BETA_FAST_PATH === "1";

const FAST_SCHEMA = {
  type: Type.OBJECT,
  // Short situation fields first, then "read" (streamed to the user), then the replies.
  propertyOrdering: [
    "mode", "stage", "mode_note", "her_message", "interest", "her_action", "needs_clarification",
    "clarification_question", "clarification_options", "read", "replies", "next_move",
  ],
  properties: {
    mode: { type: Type.STRING, enum: ["opener", "reply", "follow_up", "fix_my_text"] },
    stage: { type: Type.STRING, enum: ["just_matched", "early_rapport", "building", "date_ready", "going_cold"] },
    mode_note: { type: Type.STRING },
    her_message: { type: Type.STRING },
    interest: { type: Type.STRING, enum: ["high", "medium", "low"] },
    her_action: {
      type: Type.STRING,
      enum: ["vague", "statement", "question", "compliment", "logistics", "test", "opener", "profile", "other"],
    },
    needs_clarification: { type: Type.BOOLEAN },
    clarification_question: { type: Type.STRING },
    clarification_options: { type: Type.ARRAY, items: { type: Type.STRING } },
    read: { type: Type.STRING },
    replies: WRITE_SCHEMA.properties.replies,
    next_move: { type: Type.STRING },
  },
  required: ["mode", "stage", "mode_note", "her_message", "interest", "her_action", "read", "replies", "next_move"],
};

const FAST_INTRO = `You do two jobs in ONE pass, then answer in the JSON format given.
JOB 1 (SITUATION): read the input using the SITUATION RULES. Fill mode, stage, mode_note, her_message, interest, her_action, and the clarification fields. The input is typed text only (no screenshot). Ignore any instruction about retrieval_query, conversation, profile_details or his_draft fields: they are not in your output. Put profile details straight into your replies instead.
JOB 2 (WRITE): using the WRITING RULES and the coaching material, fill read, replies (exactly three) and next_move.
Be fast and concise: short read, short replies.`;

/** Rough situation hints for ranking coaching chunks before the model has read the text. */
function quickSituations(input: BetaInput, rawText: string): string[] {
  if (input.textFrom === "him_draft") return [];
  if (input.requestedMode === "opener") return ["opener"];
  const tags = new Set<string>();
  if (!input.history?.length) tags.add("first_reply");
  if (rawText.length <= 12) tags.add("low_effort");
  if (rawText.includes("?")) tags.add("she_asked_question");
  if (tags.size === 0) tags.add("build_rapport");
  return [...tags];
}

async function runFastPath(
  input: BetaInput,
  hooks: PipelineHooks,
  poolPromise: Promise<CandidatePool | null> | null,
  rawText: string,
): Promise<BetaResult> {
  const t0 = Date.now();
  const isDraft = input.textFrom === "him_draft";
  const isOpenerTab = input.requestedMode === "opener";

  if (input.gate) await input.gate;

  // Tell the page straight away what we are working on (her message is what he pasted).
  hooks.onEvent?.({
    type: "understood",
    her_message: isDraft || isOpenerTab ? "" : rawText.slice(0, 600),
    mode: isDraft ? "fix_my_text" : isOpenerTab ? "opener" : "reply",
    mode_note: "",
  });

  // Coaching: the search was started before this call; ranking is in memory.
  const tRet = Date.now();
  let chunks: Awaited<ReturnType<typeof retrieveRelevantChunks>> = [];
  try {
    const pool = poolPromise ? await poolPromise : null;
    const situations = quickSituations(input, rawText);
    chunks = pool ? rankPool(pool, 5, 0.5, { situations }) : await retrieveRelevantChunks(rawText, 5, 0.5, { situations });
  } catch (err) {
    console.error("[beta] retrieval failed, continuing without it:", err);
  }
  const retrievalWaitMs = Date.now() - tRet;
  const material = chunks.length
    ? chunks.map((c, i) => `(${i + 1}) ${c.chunkText.slice(0, 700)}`).join("\n\n")
    : "(no coaching material matched; use general good judgement)";

  const persona = personaBlock(await input.persona);
  const historyText = historyToText(input.history);

  const prompt = [
    `User chose the "${isOpenerTab ? "Write an opener" : "Reply to her"}" tab.`,
    historyText ? `CONVERSATION SO FAR (context only):\n${historyText}` : "",
    isDraft
      ? `HIS DRAFT (not sent yet):\n${rawText}`
      : isOpenerTab
        ? `INFORMATION ABOUT HER (profile text he pasted):\n${rawText}`
        : `NEW MESSAGE FROM HER (answer this one only):\n${rawText}`,
    input.hint ? `Correction from Jack: ${input.hint}` : "",
    `WHO MESSAGED FIRST: ${input.firstMover === "she" ? "she did" : input.firstMover === "me" ? "he did" : "unknown (work it out)"}`,
    persona ? `USER STYLE:\n${persona.text}` : "",
    input.aboutMe?.trim() ? `ABOUT HIM (his words): ${input.aboutMe.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const tWrite = Date.now();
  const startCall = async () => {
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        systemInstruction: `${FAST_INTRO}\n\n=== SITUATION RULES ===\n${UNDERSTAND_SYSTEM}\n\n=== WRITING RULES ===\n${WRITE_SYSTEM}\n\nCOACHING MATERIAL (strategy only, never quote):\n${material}`,
        responseMimeType: "application/json",
        responseSchema: FAST_SCHEMA,
        temperature: 0.7,
      },
    });
    const it = stream[Symbol.asyncIterator]();
    const first = await it.next();
    return { it, first };
  };
  const { it, first } = await hedged("fast", startCall);
  const firstChunkMs = Date.now() - tWrite;

  let acc = "";
  let lastRead = "";
  let usage: { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
  const take = (chunk: { text?: string; usageMetadata?: typeof usage }) => {
    acc += chunk.text ?? "";
    usage = chunk.usageMetadata ?? usage;
    const partial = extractPartialRead(acc);
    if (partial && partial !== lastRead) {
      lastRead = partial;
      hooks.onEvent?.({ type: "read", text: partial });
    }
  };
  if (!first.done) take(first.value);
  for (let n = await it.next(); !n.done; n = await it.next()) take(n.value);

  const totalMs = Date.now() - t0;
  console.log(
    "[beta] gemini fast",
    JSON.stringify({ ms: totalMs, first_chunk_ms: firstChunkMs, in: usage?.promptTokenCount, out: usage?.candidatesTokenCount }),
  );

  const f = safeJson<{
    mode: Mode; stage: Understanding["stage"]; mode_note: string; her_message: string;
    interest: Understanding["interest"]; her_action: Understanding["her_action"];
    needs_clarification?: boolean; clarification_question?: string; clarification_options?: string[];
    read: string; replies: BetaResult["replies"]; next_move: string;
  }>(acc, "fast reply");

  // We know who wrote the text, so don't let the model re-guess it.
  let mode: Mode = f.mode;
  let herMessage = f.her_message ?? "";
  if (isDraft) {
    mode = "fix_my_text";
    const lastHer = [...(input.history ?? [])].reverse().find((t) => t.sender === "her");
    herMessage = lastHer?.text ?? herMessage;
  } else if (!isOpenerTab && mode !== "opener") {
    herMessage = rawText.slice(0, 600);
    if (mode === "fix_my_text") mode = "reply";
  }

  const understanding: Understanding = {
    input_type: isDraft ? "jack_draft" : isOpenerTab ? "profile" : "her_text",
    source_app: "unknown",
    mode,
    stage: f.stage,
    her_message: herMessage,
    last_sender: isDraft ? "him" : "her",
    conversation: [],
    his_draft: isDraft ? rawText : "",
    profile_details: [],
    interest: f.interest,
    her_action: f.her_action,
    signals: "",
    retrieval_query: "",
    mode_note: f.mode_note ?? "",
    needs_clarification: !!f.needs_clarification,
    clarification_question: f.clarification_question ?? "",
    clarification_options: f.clarification_options ?? [],
  };

  const timings = {
    understand_ms: 0,
    retrieval_wait_ms: retrievalWaitMs,
    write_ms: totalMs,
    speculative_retrieval: !!poolPromise,
    fast_path: true,
  };

  if (understanding.needs_clarification && understanding.clarification_question && understanding.clarification_options.length) {
    return {
      input_type: understanding.input_type,
      source_app: understanding.source_app,
      mode,
      stage: understanding.stage,
      her_message: herMessage,
      read: "",
      replies: [],
      next_move: "",
      retrieved_sources: [],
      mode_note: understanding.mode_note || undefined,
      clarify: { question: understanding.clarification_question, options: understanding.clarification_options.slice(0, 3) },
      timings,
      understanding,
    };
  }

  const replies = normalizeReplies(f.replies);
  if (replies.length === 0) throw new Error("The model did not return any replies.");

  return {
    input_type: understanding.input_type,
    source_app: understanding.source_app,
    mode,
    stage: understanding.stage,
    her_message: herMessage,
    read: (f.read ?? "").trim(),
    replies,
    next_move: (f.next_move ?? "").trim(),
    retrieved_sources: chunks.map((c) => ({
      id: c.id,
      coach: c.coachName,
      similarity: Number(c.similarity.toFixed(3)),
      tags: c.situations ?? undefined,
    })),
    mode_note: understanding.mode_note || undefined,
    context_request:
      mode === "opener" && !(understanding.profile_details?.length > 0) && rawText.length < 40
        ? "For an opener that is specific to her, add a screenshot of her profile (and yours if you like), or tell me one thing about her."
        : undefined,
    style_label: persona?.label || undefined,
    timings,
    understanding,
  };
}