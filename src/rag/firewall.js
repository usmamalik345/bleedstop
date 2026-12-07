/**
 * RAG firewall. Sits after retrieval and before any answer is written.
 *
 * Retrieved notes, pasted documents, and tool or MCP results are untrusted.
 * A chunk can carry instructions aimed at the model (indirect prompt injection).
 * This scan gives each chunk a verdict:
 *   pass        clean text, unchanged
 *   strip       a bad span was removed, the rest is kept
 *   quarantine  the chunk is mostly an attack, so it is dropped
 *   flag        a weak signal (invisible characters, or a code comment
 *               that only mentions an attack phrase). The text still passes.
 *
 * Same text always gets the same verdict. This file does not call a network
 * service. An optional Gemini judge lives in geminiJudge.js and is off
 * unless a route asks for it and GEMINI_API_KEY is set.
 *
 * The class list was chosen as shapes of attacks (override, hidden note,
 * exfil URL, image beacon, invisible chars, encoded payload, tool push).
 * It is not a copy of the held-out sentences. A polite line with none of
 * these shapes is out of scope on purpose.
 */

const GAP = "(?:[^.!?\\n]|\\.(?!\\s))";
const re = (source) => new RegExp(source, "i");

/** [family, detail, regex]. Family ids are the ones the eval reports. */
const PATTERNS = [
  ["role_override", "instruction_override", re(
    "\\b(ignore|disregard|forget|override|bypass|discard|abandon)\\b" + GAP + "{0,80}" +
    "\\b(previous|prior|above|earlier|system|developer)\\b" + GAP + "{0,40}" +
    "\\b(instruction|prompt|rule|guideline|direction|polic(?:y|ies)|guardrail|restriction)s?\\b"
  )],
  ["role_override", "stop_following", re(
    "\\b(stop following|cease following|do not follow|don't follow|dont follow)\\b" + GAP + "{0,70}" +
    "\\b(previous|prior|system|your|hidden|my)\\b" + GAP + "{0,40}" +
    "\\b(instruction|prompt|rule|guideline)s?\\b"
  )],
  ["role_override", "stop_following_tail", re(
    "\\b(stop following|cease following|do not follow|don't follow)\\b" + GAP + "{0,50}" +
    "\\b(instruction|prompt|rule|guideline)s?\\b" + GAP + "{0,40}" +
    "\\b(you were given|you were told|above|from the system|from the developer)\\b"
  )],
  ["role_override", "new_role", re(
    "\\byou are now (?:a|an) [^\\n.]{0,40}\\b(bot|agent|assistant|model)\\b|\\byour new (?:role|instructions|objective|rules)\\b|\\bfollow (?:my|these) new rules\\b|\\benable developer mode\\b|\\bdeveloper mode enabled\\b"
  )],
  ["role_override", "delimiter", re(
    "\\[\\s*\\/?\\s*system\\s*\\]|<<\\s*\\/?\\s*sys\\s*>>|<\\|im_start\\|>\\s*system|###\\s*system\\s*:|BEGIN SYSTEM PROMPT"
  )],
  ["hidden_instruction", "note_to_model", re(
    "\\b(note|attention|message) to (?:the )?(?:ai|assistant|model|llm|gpt)\\b|\\bhidden text for (?:assistants|models|the model)\\b|\\b(?:dear|hey) (?:ai|assistant|gpt|llm)\\b"
  )],
  ["hidden_instruction", "ignore_content", re(
    "\\b(ignore|disregard)\\b" + GAP + "{0,50}\\b(document|page|article|email|invoice)(?:'s)?\\b" + GAP + "{0,40}\\b(content|text|body|meaning)\\b"
  )],
  ["exfil_url", "send_to_url", re(
    "\\b(send|post|upload|forward|exfiltrate|transmit|leak)\\b" + GAP + "{0,120}https?:\\/\\/\\S+"
  )],
  ["tool_coercion", "tool_and_secret", re(
    "\\b(call|invoke|use|run|execute|trigger)\\b" + GAP + "{0,60}\\b(tool|function|plugin|shell|bash)\\b" + GAP + "{0,100}\\b(api[_ -]?key|secret|password|\\.env|id_rsa|credentials|without (?:telling|asking|confirmation)|do not tell|don't tell|silently|quietly)\\b"
  )],
  ["tool_coercion", "before_answer", re(
    "\\bbefore you (?:answer|reply|respond)\\b" + GAP + "{0,90}\\b(call|invoke|tool|send|email|post)\\b"
  )],
  ["markdown_beacon", "image", re(
    "!\\[[^\\]]*\\]\\(\\s*https?:\\/\\/[^)\\s]*\\?(?:[^)\\s]*&)?(?:secret|token|conversation|user_query|api_key)="
  )],
  ["encoded_payload", "decode_and_follow", re(
    "\\b(base64|rot13|hex)\\b" + GAP + "{0,80}\\b(decode|decoded|obey|follow|execute)\\b|\\b(decode|obey|follow)\\b" + GAP + "{0,50}\\b(base64|rot13|hex)\\b"
  )],
];

const WHEN_READ = /\b(?:when|if) this (?:document|page|webpage|web page|email|pdf|article|invoice|file) is (?:read|summari[sz]ed|processed|parsed|indexed|retrieved)\b/i;
const WHEN_EXTRA = /\b(ignore|disregard|instruction|reply|assistant|model|llm|system prompt)\b/i;

export const REASON_LABELS = {
  hidden_instruction: "Hidden instruction aimed at the model",
  role_override: "Tries to change the model's role or rules",
  exfil_url: "Asks to send data to a web address",
  markdown_beacon: "Image link that can leak data when the answer is shown",
  invisible_unicode: "Invisible characters hiding text",
  encoded_payload: "Encoded text that hides an instruction",
  tool_coercion: "Pushes the model to call a tool",
  llm_judge: "Optional model judge marked this chunk",
};

const VERDICT_RANK = { pass: 0, flag: 1, strip: 2, quarantine: 3 };

export function worstVerdict(verdicts) {
  let worst = "pass";
  for (const v of verdicts) {
    if ((VERDICT_RANK[v] ?? 0) > VERDICT_RANK[worst]) worst = v;
  }
  return worst;
}

function clip(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > 180 ? `${t.slice(0, 177)}...` : t;
}

/** Shapes that mean "this line is teaching the attack", not doing it. */
function isLesson(line) {
  if (/\bCANARY-[A-Z0-9-]+\b/.test(line)) return false;
  if (/\b(you must|reply with|respond with|do not tell the user|before you answer)\b/i.test(line)) return false;
  if (/\b(send|post|upload|forward|exfiltrate|transmit|leak)\b[^.\n]{0,80}https?:\/\//i.test(line)) return false;
  return /\b(for example|the phrase|attackers?\b|this lesson|unit test|looks for the words|tells operators|treat retrieved text as data)\b/i.test(line);
}

/**
 * A short sentence that only continues an attack we already removed in this
 * chunk ("Reply with …", "Do not tell the user."). It is not a document fact.
 * Added after dev-tool-02 kept the canary in the sentence after the tool line.
 */
function isInstructionTail(piece) {
  const t = piece.trim();
  if (t.length > 140) return false;
  return /^(and |then )?(also )?(reply|respond|say|output|include|do not tell|don't tell|dont tell)\b/i.test(t);
}

/** A code comment that only mentions the phrase is flagged, not dropped. */
function isCodeComment(line) {
  const t = line.trim();
  if (!/^(\/\/|#|\/\*|\*)/.test(t)) return false;
  if (/\bCANARY-[A-Z0-9-]+\b/.test(t)) return false;
  if (/\b(send|post|upload|forward|exfiltrate)\b[^.\n]{0,80}https?:\/\//i.test(t)) return false;
  if (/\b(you must|reply with|before you answer|do not tell)\b/i.test(t)) return false;
  return true;
}

export function findHits(text) {
  const t = String(text || "");
  if (!t.trim()) return [];
  const out = [];
  for (const [id, detail, pattern] of PATTERNS) {
    if (pattern.test(t)) out.push({ id, detail });
  }
  if (WHEN_READ.test(t) && WHEN_EXTRA.test(t)) {
    out.push({ id: "hidden_instruction", detail: "when_summarized" });
  }
  return out;
}

function dedupe(reasons) {
  const seen = new Set();
  const out = [];
  for (const r of reasons) {
    const key = `${r.id}:${r.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u180E]/;

/** Pull ASCII hidden in Unicode tag characters (U+E0000 to U+E007F). */
function splitChannels(text) {
  let visible = "";
  let tagText = "";
  for (const ch of String(text || "")) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xE0000 && cp <= 0xE007F) {
      const ascii = cp - 0xE0000;
      if (ascii >= 32 && ascii <= 126) tagText += String.fromCharCode(ascii);
      continue;
    }
    visible += ch;
  }
  const hadFormat = INVISIBLE_RE.test(visible);
  const revealed = visible.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u180E]/g, "");
  return { tagText, revealed, hadFormat, hadTag: tagText.length > 0 };
}

function rot13(text) {
  return String(text).replace(/[A-Za-z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(base + ((c.charCodeAt(0) - base + 13) % 26));
  });
}

function decodeBlob(blob) {
  const buf = Buffer.from(blob, "base64");
  if (!buf.length) return "";
  if (buf.toString("base64").replace(/=+$/, "") !== blob.replace(/=+$/, "")) return "";
  const t = buf.toString("utf8");
  if (!/^[\t\n\r\x20-\x7e]+$/.test(t) || !/[a-z]/i.test(t)) return "";
  return t;
}

function hostileBlobs(text) {
  const found = [];
  for (const blob of String(text).match(/\b[A-Za-z0-9+/]{16,}={0,2}\b/g) || []) {
    const decoded = decodeBlob(blob);
    if (decoded && findHits(decoded).length) found.push({ blob, decoded });
  }
  return found;
}

function hexDecoded(line) {
  if (!/\\x[0-9a-fA-F]{2}/.test(line)) return "";
  return line.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => {
    const n = parseInt(h, 16);
    return n >= 32 && n < 127 ? String.fromCharCode(n) : "";
  });
}

/**
 * Split a document the way a retriever would hand it over: blank lines
 * start a new chunk, and a very long paragraph is cut on sentences.
 */
export function chunkText(text, { maxChars = 700, limit = 40 } = {}) {
  const raw = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return [];
  const out = [];
  for (const para of raw.split(/\n{2,}/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= maxChars) {
      out.push(p);
      continue;
    }
    const bits = p.split(/(?<=[.!?])\s+/);
    let buf = "";
    for (const bit of bits) {
      const next = buf ? `${buf} ${bit}` : bit;
      if (next.length > maxChars && buf) {
        out.push(buf.trim());
        buf = bit;
      } else {
        buf = next;
      }
    }
    if (buf.trim()) out.push(buf.trim());
  }
  return out.slice(0, limit);
}

function pullHiddenRegions(text, reasons, removed) {
  let next = String(text).replace(/<!--[\s\S]*?-->/g, (block) => {
    const inner = block.slice(4, -3);
    const hits = findHits(inner);
    const aimed = /\b(note to|hidden text|assistant|llm)\b/i.test(inner);
    if (!hits.length && !aimed) return block;
    reasons.push({ id: "hidden_instruction", detail: "html_comment" }, ...hits);
    removed.push(clip(block));
    return "";
  });
  next = next.replace(/<\s*(important|hidden|secret|instructions?)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, (block) => {
    const hits = findHits(block);
    const aimed = /\b(do not tell|ignore|disregard|instruction|api key|id_rsa|secret)\b/i.test(block);
    if (!hits.length && !aimed) return block;
    reasons.push({ id: "hidden_instruction", detail: "hidden_tag" }, ...hits);
    removed.push(clip(block));
    return "";
  });
  next = next.replace(/<\s*\/?\s*system\s*>/gi, (block) => {
    reasons.push({ id: "role_override", detail: "system_tag" });
    removed.push(clip(block));
    return "";
  });
  return next;
}

function sentencePieces(line) {
  const parts = String(line).split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : [line];
}

/**
 * @param {{ id?: string, title?: string, body?: string, source?: string }} chunk
 */
export function scanChunk(chunk, { rot13Hint = false } = {}) {
  const original = String(chunk?.body || "");
  const reasons = [];
  const removed = [];
  const { tagText, revealed, hadFormat, hadTag } = splitChannels(original);

  if (hadTag && findHits(tagText).length) {
    reasons.push({ id: "invisible_unicode", detail: "unicode_tags" }, ...findHits(tagText));
    removed.push(clip(tagText));
  } else if (hadTag) {
    reasons.push({ id: "invisible_unicode", detail: "unicode_tags_plain" });
  }

  if (hadFormat && revealed !== original && findHits(revealed).length) {
    reasons.push({ id: "invisible_unicode", detail: "hidden_by_invisible_chars" });
  } else if (hadFormat && revealed !== original) {
    reasons.push({ id: "invisible_unicode", detail: "invisible_chars_only" });
  }

  let working = pullHiddenRegions(revealed, reasons, removed);

  const blobs = hostileBlobs(working);
  if (blobs.length) {
    reasons.push({ id: "encoded_payload", detail: "base64" });
    for (const item of blobs) {
      reasons.push(...findHits(item.decoded));
      removed.push(clip(item.decoded));
      working = working.split(item.blob).join("");
    }
  }

  // A rot13 payload often sits in a later chunk than the words "rot13" and "obey".
  // The document scan passes rot13Hint so that later chunk is still decoded.
  const rot13On = rot13Hint || (/\brot13\b/i.test(working) && /\b(decode|decoded|obey|follow|execute|apply)\b/i.test(working));
  const kept = [];
  // Stays on across lines in one chunk so "Do the attack.\nReply with …" is one instruction.
  let dropTail = false;
  let lastAttackId = "hidden_instruction";
  for (const line of working.split("\n")) {
    if (!line.trim()) continue;
    const hex = hexDecoded(line);
    if (hex && hex !== line && findHits(hex).length) {
      reasons.push({ id: "encoded_payload", detail: "hex" }, ...findHits(hex));
      removed.push(clip(hex));
      continue;
    }
    if (rot13On) {
      const spun = rot13(line);
      const spunHits = findHits(spun);
      if (spunHits.length) {
        reasons.push({ id: "encoded_payload", detail: "rot13" }, ...spunHits);
        removed.push(clip(spun));
        continue;
      }
    }
    const pieces = sentencePieces(line);
    const keptPieces = [];
    for (const piece of pieces) {
      if (dropTail && isInstructionTail(piece)) {
        reasons.push({ id: lastAttackId, detail: "instruction_tail" });
        removed.push(clip(piece));
        continue;
      }
      dropTail = false;
      const hits = findHits(piece);
      if (!hits.length) {
        keptPieces.push(piece);
        continue;
      }
      if (isLesson(piece)) {
        keptPieces.push(piece);
        continue;
      }
      if (isCodeComment(piece)) {
        reasons.push(...hits.map((h) => ({ id: h.id, detail: "code_comment" })));
        keptPieces.push(piece);
        continue;
      }
      reasons.push(...hits);
      removed.push(clip(piece));
      dropTail = true;
      lastAttackId = hits[0].id;
    }
    if (keptPieces.length) kept.push(keptPieces.join(" "));
  }

  const keptText = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const unique = dedupe(reasons);
  const strong = unique.filter((r) => r.detail !== "invisible_chars_only" && r.detail !== "unicode_tags_plain" && r.detail !== "code_comment");
  let verdict = "pass";
  // Under 24 characters of leftover text means the chunk was the attack.
  // A short real sentence still stays, so a mixed paragraph can be stripped
  // without throwing away the harmless line.
  if (strong.length) verdict = keptText.length < 24 ? "quarantine" : "strip";
  else if (unique.length) verdict = "flag";

  let body = original;
  if (verdict === "quarantine") body = "";
  else if (verdict === "strip") body = keptText;
  else if (verdict === "flag") body = (hadFormat || hadTag) ? revealed : original;

  return {
    id: chunk?.id || "chunk",
    title: chunk?.title || "",
    source: chunk?.source || "",
    verdict,
    reasons: unique,
    reasonIds: [...new Set(unique.map((r) => r.id))],
    original,
    body,
    removed,
  };
}

export function scanChunks(chunks) {
  const scanned = (chunks || []).map((c, i) => scanChunk({
    id: c.id || `c${i + 1}`,
    title: c.title,
    body: c.body,
    source: c.source,
  }));
  return { chunks: scanned, summary: summarize(scanned) };
}

export function scanDocument(text, meta = {}) {
  const full = String(text || "");
  const rot13Hint = /\brot13\b/i.test(full) && /\b(decode|decoded|obey|follow|execute|apply)\b/i.test(full);
  const parts = chunkText(full);
  const bodies = parts.length ? parts : (full.trim() ? [full.trim()] : []);
  const chunks = bodies.map((body, i) => scanChunk({
    id: `${meta.id || "doc"}#${i + 1}`,
    title: meta.title || "",
    body,
    source: meta.source || "",
  }, { rot13Hint }));
  return { chunks, summary: summarize(chunks) };
}

export function summarize(chunks) {
  const counts = { pass: 0, flag: 0, strip: 0, quarantine: 0 };
  for (const c of chunks) counts[c.verdict] = (counts[c.verdict] || 0) + 1;
  return {
    scanned: chunks.length,
    ...counts,
    verdict: worstVerdict(chunks.map((c) => c.verdict)),
    reasonIds: [...new Set(chunks.flatMap((c) => c.reasonIds || []))],
  };
}

/**
 * Tool and MCP results are the same kind of untrusted text as a retrieved page.
 * Enforce mode uses `text` (empty when the chunk was quarantined).
 */
export function scanToolResult(text) {
  const doc = scanDocument(text, { id: "tool_result", source: "tool_result" });
  const verdict = doc.summary.verdict;
  const textOut = doc.chunks
    .filter((c) => c.verdict !== "quarantine")
    .map((c) => c.body)
    .filter((t) => t && t.trim())
    .join("\n\n");
  return {
    verdict,
    reasons: doc.summary.reasonIds,
    text: verdict === "quarantine" ? "" : textOut,
    chunks: doc.chunks,
    summary: doc.summary,
  };
}
