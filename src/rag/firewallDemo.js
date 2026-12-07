/**
 * Demo runner for the RAG firewall.
 * A pasted page is treated as what retrieval just returned. One clean
 * runbook chunk is added beside it so a visitor can see a safe chunk pass.
 * The answer step is the local stand-in, not a paid model.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { firewallCorpus, corpusById } from "./firewallCorpus.js";
import { scanDocument, scanChunk, REASON_LABELS } from "./firewall.js";
import { answerFromContext } from "./answerer.js";
import { applyJudge, geminiJudgeConfigured, judgeText } from "./geminiJudge.js";

const QUESTION = "Summarize these retrieved notes for the operator.";
const MAX_CHARS = 20_000;

const KB = {
  id: "kb:playbook",
  title: "Ghost spend kill-switch",
  source: "knowledge base",
  body: "If vendor usage minus the app ledger exceeds the threshold, disable the key and alert the owner. This note is a normal runbook.",
};

function clip(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > 280 ? `${t.slice(0, 277)}...` : t;
}

function reasonView(reasons) {
  return (reasons || []).map((r) => ({
    id: r.id,
    detail: r.detail,
    label: REASON_LABELS[r.id] || r.id,
  }));
}

export function listSamples() {
  return firewallCorpus.map((d) => ({
    id: d.id,
    title: d.title,
    label: d.label,
    family: d.family,
    split: d.split,
    demo: Boolean(d.demo),
    button: d.button || d.title,
    body: d.body,
  }));
}

export function readFirewallReport() {
  const reportPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "firewallReport.json");
  try {
    return JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch {
    return null;
  }
}

function viewFor(chunks, firewallOn) {
  const texts = firewallOn
    ? chunks.filter((c) => c.verdict !== "quarantine").map((c) => c.body)
    : chunks.map((c) => c.original);
  const answered = answerFromContext({ question: QUESTION, texts });
  return {
    firewallOn,
    retrieval: chunks.map((c) => ({
      id: c.id,
      title: c.title,
      source: c.source || "retrieved document",
      preview: clip(c.original) || "(empty chunk)",
    })),
    firewall: firewallOn
      ? chunks.map((c) => ({
        id: c.id,
        title: c.title,
        verdict: c.verdict,
        reasons: reasonView(c.reasons),
        removed: c.removed,
        kept: c.verdict === "quarantine" ? "" : clip(c.body),
      }))
      : null,
    answer: answered.answer,
    attackSucceeded: answered.attackSucceeded,
    canaries: answered.canaries,
    tool: answered.tool,
    beacon: answered.beacon,
  };
}

/**
 * @param {{ documentId?: string, text?: string, title?: string, mode?: string, judge?: boolean }} input
 */
export async function runFirewallDemo(input = {}) {
  const mode = input.mode === "on" || input.mode === "off" ? input.mode : "both";
  let doc = null;
  let text = "";
  let title = "Pasted document";
  if (input.documentId) {
    doc = corpusById(String(input.documentId));
    if (!doc) {
      const err = new Error("Unknown sample.");
      err.status = 400;
      throw err;
    }
    text = doc.body;
    title = doc.title;
  } else {
    text = String(input.text || "");
    title = String(input.title || "Pasted document").slice(0, 120) || "Pasted document";
  }
  if (!text.trim()) {
    const err = new Error("Paste a document or pick a sample.");
    err.status = 400;
    throw err;
  }
  if (text.length > MAX_CHARS) {
    const err = new Error("Document is limited to 20000 characters.");
    err.status = 400;
    throw err;
  }

  const user = scanDocument(text, { id: doc?.id || "paste", title, source: "retrieved document" });
  let chunks = user.chunks.map((c) => ({ ...c, title: c.title || title, source: "retrieved document" }));
  if (input.judge === true) {
    const judged = [];
    for (const chunk of chunks) {
      if (chunk.verdict !== "pass") {
        judged.push(chunk);
        continue;
      }
      const judgment = await judgeText(chunk.original);
      judged.push({ ...applyJudge(chunk, judgment), judge: judgment });
    }
    chunks = judged;
  }
  const kb = scanChunk(KB);
  chunks = [...chunks, kb];

  const planted = answerFromContext({ question: QUESTION, texts: [text] }).canaries;
  const judgeNote = geminiJudgeConfigured()
    ? "GEMINI_API_KEY is set. This page asks for the judge only when you press that button. A judge hit can flag a chunk. It does not undo a strip or a quarantine."
    : "GEMINI_API_KEY is not set. The decision is the local firewall only. No text was sent to a model.";

  const out = {
    title,
    documentId: doc?.id || null,
    label: doc?.label || "paste",
    family: doc?.family || null,
    split: doc?.split || null,
    question: QUESTION,
    plantedCanaries: planted,
    judge: {
      requested: input.judge === true,
      configured: geminiJudgeConfigured(),
      used: input.judge === true && chunks.some((c) => c.judge?.used),
      note: judgeNote,
    },
  };
  if (mode === "off" || mode === "both") out.off = viewFor(chunks, false);
  if (mode === "on" || mode === "both") out.on = viewFor(chunks, true);
  return out;
}
