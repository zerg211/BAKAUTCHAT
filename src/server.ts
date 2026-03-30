import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import OpenAI from "openai";
import { createChatService, createSessionData, type SessionData } from "./chat/service.js";
import { runManualTranscriptAudit, type ManualAuditSessionResult } from "./chat/manualTranscriptAudit.js";

dotenv.config();

const app = express();
const port = Number(process.env.PORT) || 3000;
const manualChatLogPath = path.join(process.cwd(), "datasets", "manual_chat_runs.jsonl");
const manualChatAuditRunsPath = path.join(process.cwd(), "datasets", "manual_chat_audit_runs.jsonl");

app.use(cors());
app.use(express.json());
app.use(express.static("public"));

const apiKey = process.env.OPENAI_API_KEY?.trim();
const openaiClient = apiKey ? new OpenAI({ apiKey }) : null;
const chatService = createChatService(openaiClient);
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 часа
const SESSION_MAX_SIZE = 500;
const sessions = new Map<string, { data: SessionData; lastAccess: number }>();
let manualAuditQueue: Promise<void> = Promise.resolve();

function evictStaleSessions(): void {
  const now = Date.now();
  for (const [id, entry] of sessions) {
    if (now - entry.lastAccess > SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }
  if (sessions.size > SESSION_MAX_SIZE) {
    const sorted = [...sessions.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    const toRemove = sorted.slice(0, sessions.size - SESSION_MAX_SIZE);
    for (const [id] of toRemove) {
      sessions.delete(id);
    }
  }
}

function getSession(sessionId: string): SessionData {
  evictStaleSessions();
  const existing = sessions.get(sessionId);
  if (existing) {
    existing.lastAccess = Date.now();
    return existing.data;
  }

  const created = createSessionData();
  sessions.set(sessionId, { data: created, lastAccess: Date.now() });
  return created;
}

async function appendManualChatLog(entry: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(manualChatLogPath), { recursive: true });
  await fs.appendFile(manualChatLogPath, `${JSON.stringify(entry)}\n`, "utf8");
}

function scheduleManualTranscriptAudit(): void {
  manualAuditQueue = manualAuditQueue
    .catch(() => undefined)
    .then(async () => {
      await runManualTranscriptAudit({
        transcriptPath: manualChatLogPath,
        auditRunsPath: manualChatAuditRunsPath,
      });
    })
    .catch((error) => {
      console.error("Ошибка manual transcript audit:", error);
    });
}

async function readManualTranscript(sessionId: string): Promise<Record<string, unknown>[]> {
  try {
    const raw = await fs.readFile(manualChatLogPath, "utf8");
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.sessionId === sessionId);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

async function readManualTranscriptAudit(sessionId: string): Promise<ManualAuditSessionResult | null> {
  try {
    const raw = await fs.readFile(manualChatAuditRunsPath, "utf8");
    const audits = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ManualAuditSessionResult);

    return audits.find((entry) => entry.sessionId === sessionId) || null;
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    llm: Boolean(openaiClient),
  });
});

app.get("/api/transcripts/:sessionId", async (req, res) => {
  try {
    const sessionId = req.params.sessionId;

    if (!sessionId) {
      return res.status(400).json({ error: "sessionId не передан" });
    }

    const transcript = await readManualTranscript(sessionId);
    return res.json({ sessionId, turns: transcript });
  } catch (error: any) {
    console.error("Ошибка /api/transcripts/:sessionId:", error);
    return res.status(500).json({ error: error?.message || "Не удалось прочитать транскрипт" });
  }
});

app.get("/api/transcripts/:sessionId/audit", async (req, res) => {
  try {
    const sessionId = req.params.sessionId;

    if (!sessionId) {
      return res.status(400).json({ error: "sessionId не передан" });
    }

    const audit = await readManualTranscriptAudit(sessionId);
    return res.json({ sessionId, audit });
  } catch (error: any) {
    console.error("Ошибка /api/transcripts/:sessionId/audit:", error);
    return res.status(500).json({ error: error?.message || "Не удалось прочитать audit этой сессии" });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const message = req.body?.message;
    const sessionId = req.body?.sessionId;

    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Сообщение не передано" });
    }

    if (!sessionId || typeof sessionId !== "string") {
      return res.status(400).json({ error: "sessionId не передан" });
    }

    const session = getSession(sessionId);
    const result = await chatService.handleMessage({ message, session });

    sessions.set(sessionId, { data: session, lastAccess: Date.now() });

    try {
      await appendManualChatLog({
        createdAt: new Date().toISOString(),
        sessionId,
        turn: session.turn,
        userMessage: message,
        assistantReply: result.reply,
        category: result.category,
        intent: result.intent,
        stage: session.structured.stage,
        nextBestAction: session.structured.nextBestAction,
        stickyCategory: session.stickyCategory,
        structured: session.structured,
        products: result.products || [],
        images: result.images || [],
      });
      scheduleManualTranscriptAudit();
    } catch (logError) {
      console.error("Ошибка записи manual chat transcript:", logError);
    }

    return res.json({
      reply: result.reply,
      category: result.category,
      intent: result.intent,
      stage: session.structured.stage,
      sessionId,
      images: result.images || [],
      products: result.products || [],
    });
  } catch (error: any) {
    console.error("Ошибка /api/chat:", error);

    return res.status(500).json({
      error: error?.message || "Ошибка сервера при обработке чата",
      details: error?.status || null,
    });
  }
});

app.post("/api/chat/follow-up", async (req, res) => {
  try {
    const sessionId = req.body?.sessionId;
    const minIdleMs = Number(req.body?.minIdleMs) || 45_000;
    const userTyping = req.body?.userTyping === true || req.body?.isUserTyping === true;

    if (!sessionId || typeof sessionId !== "string") {
      return res.status(400).json({ error: "sessionId не передан" });
    }

    const sessionEntry = sessions.get(sessionId);
    if (!sessionEntry) {
      return res.json({ reply: null, sessionId, products: [], images: [] });
    }

    const session = sessionEntry.data;
    sessionEntry.lastAccess = Date.now();

    const result = await chatService.handleIdleFollowUp({ session, isUserTyping: userTyping, minIdleMs });

    if (!result) {
      return res.json({ reply: null, sessionId, products: [], images: [] });
    }

    return res.json({
      reply: result.reply,
      category: result.category,
      intent: result.intent,
      stage: session.structured.stage,
      sessionId,
      images: result.images || [],
      products: result.products || [],
    });
  } catch (error: any) {
    console.error("Ошибка /api/chat/follow-up:", error);

    return res.status(500).json({
      error: error?.message || "Ошибка сервера при авто-follow-up",
      details: error?.status || null,
    });
  }
});

app.listen(port, () => {
  console.log(`Сервер запущен: http://localhost:${port}`);
  if (!openaiClient) {
    console.log("OPENAI_API_KEY не задан, ответы будут без LLM-полировки.");
  }
});
