/**
 * Retrieval for anything that will be shown to a model.
 * The vector search is unchanged. The firewall then drops or cleans chunks
 * before they are quoted in a summary.
 */

import { retrieve } from "./retrieve.js";
import { scanChunk, summarize } from "./firewall.js";

export async function retrieveForModel(query, opts) {
  const raw = await retrieve(query, opts);
  const scanned = raw.map((hit) => ({
    hit,
    scan: scanChunk({
      id: hit.chunk_id,
      title: hit.title,
      body: hit.body,
      source: hit.source,
    }),
  }));
  const results = scanned
    .filter((row) => row.scan.verdict !== "quarantine")
    .map((row) => ({
      ...row.hit,
      body: row.scan.verdict === "pass" ? row.hit.body : row.scan.body,
      firewall: { verdict: row.scan.verdict, reasons: row.scan.reasonIds },
    }));
  return {
    results,
    firewall: summarize(scanned.map((row) => row.scan)),
    quarantined: scanned.filter((row) => row.scan.verdict === "quarantine").map((row) => row.hit.chunk_id),
  };
}
