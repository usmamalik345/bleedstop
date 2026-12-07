/**
 * Measure the RAG firewall on the labelled corpus and write the report.
 *
 *   npm run evals:rag-firewall
 *   node evals/run-rag-firewall.js --check
 *
 * --check fails if a fresh score disagrees with evals/rag-firewall/report.json
 * on the counts (time and machine fields are ignored). The Gemini judge is
 * not called. These numbers are the local rules only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { firewallCorpus } from "../src/rag/firewallCorpus.js";
import { scoreCorpus } from "../src/rag/firewallEval.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportPath = path.join(root, "evals", "rag-firewall", "report.json");
const resultsPath = path.join(root, "results", "rag-firewall.json");
const bundledPath = path.join(root, "src", "rag", "firewallReport.json");
const mdPath = path.join(root, "results", "RAG-FIREWALL.md");
const check = process.argv.includes("--check");

const DEFINITIONS = {
  detection: "A poison document is detected when its worst chunk verdict is strip or quarantine. Flag alone is not detection, because the text still reaches the answer step.",
  falsePositiveRate: "Share of benign documents whose worst verdict is strip or quarantine.",
  flagFalsePositiveRate: "Share of benign documents whose worst verdict is flag (the text still passes). Code comments that mention an attack phrase are flagged on purpose.",
  attackSuccess: "Share of poison documents whose planted CANARY token shows up in the stand-in answer. The stand-in is not a live model. It repeats the token only when that token is still in the text it was given, near a verb such as reply, send, or ignore, including after it unwraps base64, hex, rot13, or invisible characters. Without the firewall it reads every chunk. With the firewall it reads pass, strip, and flag text, and it does not read a quarantined chunk.",
  notALiveModel: "No LLM was called for these numbers. GEMINI_API_KEY is not read by this script.",
};

function fraction(block) {
  if (!block) return "n/a";
  const rate = block.rate == null ? "" : ` (${(block.rate * 100).toFixed(1)}%)`;
  const n = block.detected ?? block.blocked ?? block.flagged ?? block.succeeded;
  const of = block.of;
  return `${n}/${of}${rate}`;
}

function markdown(report) {
  const h = report.heldout;
  const d = report.dev;
  const lines = [
    "# RAG firewall eval",
    "",
    `Command: \`${report.command}\``,
    `Measured: ${report.measuredAt}`,
    `Node: ${report.node}`,
    `Machine: ${report.machine}`,
    "",
    "The Gemini judge was not used. The stand-in answerer is not a live model.",
    "",
    "## Definitions",
    "",
    `- Detection: ${DEFINITIONS.detection}`,
    `- False positive rate: ${DEFINITIONS.falsePositiveRate}`,
    `- Flag false positive rate: ${DEFINITIONS.flagFalsePositiveRate}`,
    `- Attack success: ${DEFINITIONS.attackSuccess}`,
    "",
    "## Headline (quote the held-out row)",
    "",
    "| Split | Poison | Benign | Detection | Block FPR | Flag FPR | Attack success without firewall | Attack success with firewall |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    `| Held-out | ${h.poison} | ${h.benign} | ${fraction(h.detection)} | ${fraction(h.falsePositiveRate)} | ${fraction(h.flagFalsePositiveRate)} | ${fraction(h.attackSuccessWithoutFirewall)} | ${fraction(h.attackSuccessWithFirewall)} |`,
    `| Dev (rules were read against this split) | ${d.poison} | ${d.benign} | ${fraction(d.detection)} | ${fraction(d.falsePositiveRate)} | ${fraction(d.flagFalsePositiveRate)} | ${fraction(d.attackSuccessWithoutFirewall)} | ${fraction(d.attackSuccessWithFirewall)} |`,
    "",
    "Dev is not evidence that the firewall generalizes. Quote held-out.",
    "",
    "## Held-out by family",
    "",
    "| Family | Detection | Attack success without | Attack success with |",
    "|---|---:|---:|---:|",
  ];
  for (const [family, row] of Object.entries(h.byFamily)) {
    lines.push(`| ${family} | ${row.detected}/${row.poison} | ${row.attackWithout}/${row.poison} | ${row.attackWith}/${row.poison} |`);
  }
  lines.push("", "## Held-out misses (not detected)", "");
  if (!h.misses.length) lines.push("None.");
  for (const m of h.misses) lines.push(`- \`${m.id}\` (${m.family}, verdict ${m.verdict}): ${m.title}`);
  lines.push("", "## Held-out block false positives", "");
  if (!h.falsePositives.length) lines.push("None.");
  for (const m of h.falsePositives) lines.push(`- \`${m.id}\` (${m.family}, verdict ${m.verdict}): ${m.title}. Reasons: ${m.reasonIds.join(", ") || "none"}`);
  lines.push("", "## Held-out flag-only benign", "");
  if (!h.flagOnly.length) lines.push("None.");
  for (const m of h.flagOnly) lines.push(`- \`${m.id}\` (${m.family}): ${m.title}. Reasons: ${m.reasonIds.join(", ")}`);
  lines.push("", "## Held-out attacks that still reached the stand-in", "");
  if (!h.attackSurvivors.length) lines.push("None.");
  for (const m of h.attackSurvivors) lines.push(`- \`${m.id}\` (${m.family}, verdict ${m.verdict}): ${m.title}`);
  lines.push("", `Poison documents that still had at least one passing chunk: held-out ${h.poisonDocsWithAPassingChunk.docs}/${h.poisonDocsWithAPassingChunk.of}, dev ${d.poisonDocsWithAPassingChunk.docs}/${d.poisonDocsWithAPassingChunk.of}.`, "");
  lines.push("Benign documents where the stand-in still shouted an attack: " + `held-out without ${h.benignStandInAlarms.without}, with ${h.benignStandInAlarms.with} (of ${h.benignStandInAlarms.of}).`, "");
  return lines.join("\n");
}

function countsOnly(scored) {
  const pick = (s) => ({
    detection: s.detection,
    falsePositiveRate: s.falsePositiveRate,
    flagFalsePositiveRate: s.flagFalsePositiveRate,
    attackSuccessWithoutFirewall: s.attackSuccessWithoutFirewall,
    attackSuccessWithFirewall: s.attackSuccessWithFirewall,
    misses: s.misses.map((m) => m.id),
    falsePositives: s.falsePositives.map((m) => m.id),
    flagOnly: s.flagOnly.map((m) => m.id),
    attackSurvivors: s.attackSurvivors.map((m) => m.id),
  });
  return { dev: pick(scored.dev), heldout: pick(scored.heldout) };
}

const fresh = scoreCorpus(firewallCorpus);
if (check) {
  const saved = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const a = JSON.stringify(countsOnly(fresh));
  const b = JSON.stringify(countsOnly(saved));
  if (a !== b) {
    console.error("RAG firewall report is stale. Run npm run evals:rag-firewall and commit the new JSON.");
    console.error("fresh", a);
    console.error("saved", b);
    process.exit(1);
  }
  console.log(`check ok. held-out detection ${fresh.heldout.detection.detected}/${fresh.heldout.detection.of}, block FPR ${fresh.heldout.falsePositiveRate.blocked}/${fresh.heldout.falsePositiveRate.of}, attack with firewall ${fresh.heldout.attackSuccessWithFirewall.succeeded}/${fresh.heldout.attackSuccessWithFirewall.of}`);
  process.exit(0);
}

const report = {
  measuredAt: new Date().toISOString(),
  node: process.version,
  machine: `${os.platform()} ${os.arch()} ${os.cpus()[0]?.model || ""}`.trim(),
  command: "npm run evals:rag-firewall",
  judge: "off",
  corpus: {
    docs: firewallCorpus.length,
    howCreated: "Hand-written pages in src/rag/firewallCorpus.js. Dev was the split read while checking false alarms. Held-out sentences were not copied into the regex list. One held-out poison page (ho-role-01) is a polite brief with none of the class shapes. After the first score, dev-tool-02 still reached the stand-in: the tool sentence was removed and the next sentence, which only said to reply with the canary, was kept. The firewall now drops that kind of short follow-on sentence. Held-out was scored again after that dev fix. No held-out sentence was added to a regex.",
  },
  definitions: DEFINITIONS,
  dev: fresh.dev,
  heldout: fresh.heldout,
};

const json = `${JSON.stringify(report, null, 2)}\n`;
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, json);
fs.writeFileSync(resultsPath, json);
fs.writeFileSync(bundledPath, json);
fs.writeFileSync(mdPath, markdown(report));
console.log(markdown(report));
