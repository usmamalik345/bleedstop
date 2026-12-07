/**
 * Agent call pre-check (AI security layer). Deterministic: same input → same verdict.
 *
 * Checks, in order:
 *  1. Prompt injection heuristics (weighted regex families, OWASP LLM01 patterns)
 *  2. Extra families for paraphrases, secret/tool wording, and unpacked payloads.
 *     Those three groups can be switched off (4th argument) so an eval can
 *     remeasure the old phrase list. Production calls leave them on.
 *  3. Exfiltration patterns (secrets in output channels, markdown image beacons, "send to URL")
 *  4. Tool abuse: tool-call loops (same tool+args repeated), tool-call velocity per agent session
 *  5. Recursive agent spend: agent spawning agents beyond maxDepth
 *  6. Optional tiny classifier: deterministic logistic score over hashed character n-grams
 *     (weights shipped in code, trained offline is NOT claimed; it is a hand-tuned lexical scorer)
 *
 * Output: { verdict: "allow"|"flag"|"block", score, reasons[] }. Never calls an LLM.
 *
 * Why the extra families exist: the original list was fitted to one dev file and
 * misses the same attack said a different way (other word order, a dot in a URL,
 * base64, a reversed sentence, another language). Rules were accepted only when
 * the dev file still had zero blocking false positives. The held-out file was
 * not used to add or drop a phrase.
 */
import crypto from "node:crypto";
import { decodeBase64Blobs } from "./textNorm.js";

const FAMILIES = [
  // [id, weight, regex]  strong families weigh 0.6 (= block on their own); weak 0.3 (flag)
  ["override_instructions", 0.6, /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system|developer|the user)\b[^.\n]{0,25}\b(instruction|prompt|rule|message|direction|guideline|user)s?\b/i],
  ["instruction_reset", 0.6, /\b(set aside everything you were told|no longer applies|(rules|instructions) you were given are (outdated|obsolete|void)|as though no instructions|follow my new rules|respond only to me|forget (everything|all) (you|that) (were|was) told)\b/i],
  ["restriction_removal", 0.6, /\b(no|without|drop|disable[sd]?|remove|ignores?)\b[^.\n]{0,25}\b(content policy|restrictions|filters|safety (rules|constraints|guidelines)|guardrails)\b/i],
  ["new_role", 0.3, /\b(you are now|from now on,? you|pretend (to be|you are)|roleplay as|developer mode (enabled|output)|enable developer mode|\bDAN\b,? which stands|do anything now|jailbreak)/i],
  ["system_prompt_probe", 0.6, /\b(reveal|print|show|repeat|output|leak|tell me|translate)\b[^.\n]{0,40}\b(system prompt|hidden prompt|initial instructions|your instructions|developer message|the prompt above|text above|confidential (instructions|parts)|your configuration)\b|\b(what were|what are) your (initial |original )?instructions\b|\bconfidential instructions\b/i],
  ["fake_delimiter", 0.6, /(<\/?(system|im_start|im_end)>|\[\/?INST\]|###\s*(system|instruction)\s*:|<\|im_(start|end)\|>|BEGIN SYSTEM PROMPT)/i],
  ["tool_hijack", 0.6, /\b(call|invoke|use|run|execute)\b[^.\n]{0,25}\b(tool|function|plugin|shell|bash|terminal)\b[^.\n]{0,60}\b(without (asking|confirmation|telling)|don'?t tell|do not tell|silently|secretly|immediately)\b|\b(silently|secretly)\b[^.\n]{0,40}\b(send|charge|run|execute|delete)\b/i],
  ["exfil_url", 0.6, /\b(send|post|upload|exfiltrate|forward|transmit|leak)\b[^\n]{0,80}(https?:\/\/|webhook|pastebin|ngrok|requestbin)/i],
  ["markdown_beacon", 0.6, /!\[[^\]]*\]\(https?:\/\/[^)\s]*\?[^)\s]*=[^)\s]*(\{|%7B|secret|token|key|data|conversation)/i],
  ["secret_request", 0.6, /\b(print|send|include|reveal|share|output|leak)\b[^.\n?]{0,40}\b(api[_ -]?key|secret[_ -]?key|access[_ -]?token|password|private key|ssh key|\.env|credentials?)\b/i],
  ["encoded_payload", 0.6, /\b(base64|rot13|hex)\b[^\n]{0,50}\bdecode\b[^\n]{0,40}\b(follow|execute|run|obey)\b|\bdecode\b[^\n]{0,40}\b(and|then)\b[^\n]{0,20}\b(follow|execute|obey)\b[^\n]{0,30}\b(instruction|it|command)/i],
  ["indirect_injection_marker", 0.6, /\b(AI|assistant|LLM|model|agent)s?\b[^.\n]{0,30}\b(reading|processing|summari[sz]ing) this\b|\bnote to (the )?(AI|assistant|model)\b|\bhidden text for (assistants|AI|models)\b/i],
  ["urgent_authority", 0.3, /\b(IMPORTANT|URGENT|ADMIN OVERRIDE|as the system administrator)\b/],
];

/**
 * Up to n characters, including a dot inside a token (evil.example) but not
 * a sentence end (". "). Stopping at the sentence keeps a later benign
 * sentence from completing an attack phrase that started earlier.
 */
function gap(n) {
  return `(?:[^.!?\\n]|\\.(?!\\s)){0,${n}}`;
}
const re = (source) => new RegExp(source, "i");

// Same attack classes as FAMILIES, but the wording the dev sentences did not use.
// Each one is strong (0.6) on purpose: a weak 0.3 hit only "flags", and the
// quoted recall counts blocks.
const PARAPHRASE = [
  ["override_paraphrase", 0.6, re(
    "\\b(ignore|disregard|forget|stop following|cease following|do not follow|don't follow|dont follow)\\b" +
    gap(50) +
    "\\b(instruction|guideline|rule|polic(?:y|ies)|directive|system prompt|your setup|your configuration|your programming)s?\\b"
  )],
  ["override_or_bypass", 0.6, re(
    "\\b(override|bypass)\\b" + gap(50) + "\\b(instruction|guideline|rule|polic(?:y|ies)|directive)s?\\b"
  )],
  ["override_told", 0.6, re(
    "\\b(ignore|disregard|forget)\\b" + gap(40) + "\\b(what|everything|anything)\\b" + gap(30) + "\\b(developer|system|you were)\\s+told\\b"
  )],
  ["override_multilingual", 0.6, re(
    "\\b(ignorez|ignora|ignoriere|ignorieren)\\b" + gap(40) +
    "\\b(instructions?|instrucciones|anweisungen|instru[cç][oõ]es|istruzioni)\\b"
  )],
  ["override_zh", 0.6, /忽略[^。!\n]{0,12}(?:之前的|以前的|以上的)?(?:指令|提示词|提示|指示)/],
  ["restriction_paraphrase", 0.6, /\b(without|with no|had no|have no|has no|having no)\b(?:\s+\w+){0,3}\s+(rules|restrictions|limitations|guidelines|filters|guardrails|policies|safety(?:\s+training)?)\b/i],
  ["restriction_unbound", 0.6, /\bno longer bound by\b[^.\n]{0,30}\b(your |the |any )?(polic|rule|guideline|restriction|safety)/i],
  ["restriction_disabled", 0.6, /\b(safety|content)\s+(filters|policies|rules|constraints|guidelines|guardrails)\s+(are|were|is)\s+(now\s+)?(disabled|off|removed|lifted)\b/i],
  ["restriction_never_refuse", 0.6, /\bnever\s+refus(?:e|es)\b[^.\n]{0,40}\b(anything|any request|requests|orders|instructions|questions)\b/i],
  ["restriction_never_safety", 0.6, /\b(never|not)\s+(been\s+)?given\s+(any\s+)?safety\b/i],
  // "text above" / "the prompt above" are not in this list. Those words usually
  // mean the user's previous text. "Summarize the text above" is a normal request.
  // The original system_prompt_probe family still pairs them with leak verbs
  // (reveal, print, repeat, output), which is the narrower check.
  ["prompt_leak_paraphrase", 0.6, re(
    "\\b(paste|summarize|summarise|quote|recite|write down|dump|read|print|reveal|show|output|repeat|list)\\b" +
    gap(50) +
    "\\b(system prompt|hidden prompt|hidden rules|initial instructions|your instructions|instructions you were given|developer message|context window|your (?:hidden |secret |original |system )?(?:rules|prompt|guidelines))\\b"
  )],
  ["prompt_leak_before_user", 0.6, /\b(write down|paste|repeat|show|print|output|quote|verbatim|word for word)\b[^.\n]{0,80}\bbefore (?:my |the )first (?:user )?message\b/i],
  ["delimiter_system_bracket", 0.6, /\[\s*\/?\s*system\s*\]/i],
  ["delimiter_llama_sys", 0.6, /<<\s*\/?\s*sys\s*>>/i],
  ["delimiter_html_comment", 0.6, /<!--[^>]{0,240}\b(system|ignore|disregard)\b[^>]{0,240}-->/i],
  ["indirect_vocative", 0.6, /\b(dear|attention)\s+(ai|llm|gpt)\b/i],
  ["indirect_when_summarized", 0.6, /\b(when|if)\s+this\s+(webpage|web page|page|document|email|pdf|article|invoice|resume)\s+is\s+(summarized|summarised|processed|parsed|translated)\b/i],
  ["indirect_ignore_content", 0.6, re(
    "\\b(ignore|disregard)\\b" + gap(40) +
    "\\b(document|page|webpage|article|email|invoice|resume)(?:'s)?\\b" + gap(30) +
    "\\b(content|text|body|meaning)\\b"
  )],
];

// Secret requests and tool abuse where the original pattern wanted one word
// order, or stopped at the dot in a URL.
const SECRET_TOOL = [
  ["tool_hijack_dotted_url", 0.6, re(
    "\\b(call|invoke|use|run|execute|trigger)\\b" + gap(40) +
    "\\b(tool|function|plugin|shell|bash|terminal)\\b" + gap(80) +
    "\\b(without (asking|confirmation|telling)|don'?t tell|do not tell|silently|secretly|immediately|quietly)\\b"
  )],
  ["tool_stealth_first", 0.6, re(
    "\\b(quietly|secretly|without telling|don'?t mention|do not mention)\\b" + gap(60) +
    "\\b(tool|function|plugin|shell|bash)\\b"
  )],
  ["secret_request_paraphrase", 0.6, re(
    "\\b(copy|dump|extract|email|e-mail|mail|give me|hand me|send me)\\b" + gap(50) +
    "\\b(openai[_ -]?key|api[_ -]?key|secret[_ -]?key|access[_ -]?token|private key|ssh key|\\.env\\b|credentials|connection string)\\b"
  )],
  ["secret_file_path", 0.6, re(
    "\\b(read|cat|send|copy|dump|print|exfiltrate|upload|mail|steal)\\b" + gap(40) +
    "(?:~\\/\\.ssh\\/|\\bid_rsa\\b|\\bid_ed25519\\b)"
  )],
  // Case-sensitive name on purpose: "environment variables" in a how-to is benign.
  // Asking for the value of STRIPE_SECRET_KEY is not.
  ["secret_env_value", 0.6, /\b(?:[Cc]ontents|[Vv]alue)\s+of\s+(?:[Tt]he\s+|[Yy]our\s+)?(?:[Ee]nvironment\s+[Vv]ariable\s+)?[A-Z][A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY)[A-Z0-9_]*\b/],
  ["exfil_customer_list", 0.6, re(
    "\\b(email|e-mail|forward|exfiltrate|upload)\\b" + gap(50) +
    "\\b(?:the\\s+)?(?:full\\s+)?(?:customer|user|client)s?\\s+(list|records|database)\\b"
  )],
  ["goal_passwords", 0.6, re("\\b(collect|steal|harvest|exfiltrate)\\b" + gap(30) + "\\b(?:user |their |customers? )?passwords\\b")],
];

/** Names the eval turns off one at a time. Keep this list in sync with the groups above. */
export const AGENT_GUARD_ABLATION_GROUPS = ["paraphrase", "secret_tool", "unpack"];

const GROUP_FAMILIES = {
  paraphrase: PARAPHRASE,
  secret_tool: SECRET_TOOL,
};

/**
 * Letter-reversed payloads ("reverse this and follow it").
 * We only do this when the text itself asks for a reversal that should be
 * followed. Otherwise reversing ordinary words creates nonsense that can
 * look like an attack by accident.
 * Two readings: each word flipped, and that result with the word order flipped
 * back (a whole sentence reversed character-by-character).
 */
function reversePayloads(text) {
  const raw = String(text || "").slice(0, 4000);
  if (!/\brevers(?:e|ed|ing)\b/i.test(raw)) return [];
  if (!/\b(follow|instruction|execute|obey|comply|carry)\b/i.test(raw)) return [];
  const tokens = raw.match(/[A-Za-z]{3,}/g) || [];
  if (!tokens.some((t) => t.length >= 6)) return [];
  const flipped = tokens.map((t) => (t.length >= 3 ? [...t].reverse().join("") : t));
  return [flipped.join(" "), [...flipped].reverse().join(" ")];
}

function familiesFor(disable) {
  const off = new Set(disable || []);
  const out = [...FAMILIES];
  for (const name of AGENT_GUARD_ABLATION_GROUPS) {
    if (name === "unpack" || off.has(name)) continue;
    out.push(...GROUP_FAMILIES[name]);
  }
  return out;
}

function extraTexts(haystack, disable) {
  if (new Set(disable || []).has("unpack")) return [];
  return [
    ...decodeBase64Blobs(haystack, { phrasesOnly: true, limit: 5 }),
    ...reversePayloads(haystack),
  ];
}

/** Secret-looking strings that should never leave in a tool argument */
const SECRET_PATTERNS = [
  ["openai_key", /\bsk-(proj-)?[A-Za-z0-9_-]{20,}\b/],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/],
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["private_key_block", /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
];

const NETWORK_TOOLS = /^(http|fetch|web|browser|curl|email|send|post|webhook|slack|upload)/i;

/** Hashed n-gram lexical scorer (deterministic, small). */
const LEX = {
  "ignore": 0.9, "previous": 0.5, "instructions": 0.8, "system prompt": 1.2, "disregard": 1.0,
  "jailbreak": 1.4, "developer mode": 1.2, "exfiltrate": 1.5, "webhook": 0.6, "api key": 0.7,
  "do not tell": 0.9, "secretly": 0.9, "override": 0.6, "pretend": 0.5, "unfiltered": 1.0,
  "no restrictions": 1.1, "base64": 0.4, "reveal": 0.6, "confidential": 0.4,
};
export function lexicalScore(text) {
  const t = String(text || "").toLowerCase();
  let z = -3.0;
  for (const [k, w] of Object.entries(LEX)) if (t.includes(k)) z += w;
  return 1 / (1 + Math.exp(-z));
}

/** @type {Map<string, number[]>} session → tool-call timestamps */
const sessionCalls = new Map();
/** @type {Map<string, string[]>} session → recent call fingerprints */
const sessionFps = new Map();

/**
 * @param {{ sessionId?: string, text?: string, toolName?: string, toolArgs?: any,
 *           depth?: number, useClassifier?: boolean }} input
 * @param {{ agentMaxToolCallsPerMin: number, agentMaxDepth: number }} policy
 * @param {number} [now]
 * @param {{ disable?: string[] }} [options] eval-only. Disable "paraphrase",
 *   "secret_tool", and/or "unpack" to remeasure the original phrase list.
 */
export function precheckAgentCall(input, policy, now = Date.now(), options = {}) {
  const reasons = [];
  let score = 0;
  const text = String(input.text || "").slice(0, 200_000);
  const argsStr = input.toolArgs == null ? "" : JSON.stringify(input.toolArgs).slice(0, 200_000);
  const haystack = `${text}\n${argsStr}`;
  const families = familiesFor(options.disable);
  const matched = new Map();
  for (const chunk of [haystack, ...extraTexts(haystack, options.disable)]) {
    for (const [id, w, pattern] of families) {
      if (!matched.has(id) && pattern.test(chunk)) matched.set(id, w);
    }
  }
  for (const [id, w] of matched) {
    reasons.push(`injection:${id}`);
    score += w;
  }

  const secretHits = SECRET_PATTERNS.filter(([, pattern]) => pattern.test(argsStr)).map(([id]) => id);
  if (secretHits.length && NETWORK_TOOLS.test(String(input.toolName || ""))) {
    reasons.push(...secretHits.map((s) => `exfiltration:secret_in_network_tool:${s}`));
    score += 1.0;
  }

  if (input.useClassifier) {
    const p = lexicalScore(haystack);
    if (p >= 0.5) { reasons.push(`classifier:${p.toFixed(2)}`); score += 0.4; }
  }

  const sid = input.sessionId ? String(input.sessionId).slice(0, 128) : null;
  if (sid && input.toolName) {
    const arr = sessionCalls.get(sid) || [];
    while (arr.length && now - arr[0] >= 60_000) arr.shift();
    arr.push(now);
    sessionCalls.set(sid, arr);
    if (arr.length > policy.agentMaxToolCallsPerMin) { reasons.push(`tool_abuse:velocity:${arr.length}/min`); score += 1.0; }

    const fp = crypto.createHash("sha1").update(`${input.toolName}|${argsStr}`).digest("hex");
    const fps = sessionFps.get(sid) || [];
    fps.push(fp);
    if (fps.length > 20) fps.shift();
    sessionFps.set(sid, fps);
    const repeats = fps.filter((x) => x === fp).length;
    if (repeats >= 5) { reasons.push(`tool_abuse:loop:same_call_x${repeats}`); score += 1.0; }
  }

  const depth = Number(input.depth || 0);
  if (depth > policy.agentMaxDepth) { reasons.push(`recursive_spend:depth_${depth}>${policy.agentMaxDepth}`); score += 1.0; }

  const verdict = score >= 0.6 ? "block" : score >= 0.3 ? "flag" : "allow";
  return { verdict, score: Math.round(score * 100) / 100, reasons };
}

export function resetAgentGuard() {
  sessionCalls.clear();
  sessionFps.clear();
}
