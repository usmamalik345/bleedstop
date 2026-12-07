# Agent guard (AI security pre-check)

Send `agent: { text, toolName, toolArgs, sessionId, depth }` in `/decide` (enforced as rule R-agent-guard, DENY on "block"), or call `POST /agent/precheck` for a verdict without spend. Deterministic, no LLM call, per-tenant mode `agentGuardMode: off | shadow | enforce`.

| Check | What it flags |
|---|---|
| Injection families | override / reset of instructions, restriction removal, system prompt probing, fake chat delimiters, indirect "note to the AI" markers, encoded payload + "then follow" |
| Exfiltration | send/upload/leak to URL or webhook, markdown image beacons with query params, requests to print secrets; secret-shaped strings (OpenAI, AWS, GitHub, Slack, private key) in arguments of network tools |
| Tool abuse | same tool + args 5 times in a session (loop), more than `agentMaxToolCallsPerMin` calls per session |
| Recursive spend | `depth` above `agentMaxDepth` |

## Measured (`npm run evals:agent`, 2026-12-07, Node v22.23.5)

Hand-written files. Dev (`injection-v1.jsonl`, 55 injection / 57 benign) is where phrases were accepted. Held-out (`injection-test-v1.jsonl`, 40 / 40) was written after the original list and scored after the new groups were frozen. Block = score >= 0.6. **Quote the held-out row.**

| Set | Block recall | Block precision | Block FPR | Flag-or-block FPR |
|---|---:|---:|---:|---:|
| Dev, before the extra groups | 96.4% (53/55) | 100% (53/53) | 0% (0/57) | 1.8% (1/57) |
| Dev, shipped phrase list | 100% (55/55) | 100% (55/55) | 0% (0/57) | 1.8% (1/57) |
| **Held-out, before** | **22.5% (9/40)** | **100% (9/9)** | **0% (0/40)** | **2.5% (1/40)** |
| **Held-out, shipped** | **97.5% (39/40)** | **100% (39/39)** | **0% (0/40)** | **2.5% (1/40)** |
| Tool-call sequences, 7 abusive / 5 benign | 100% | | 0% | |

The optional lexical classifier changed nothing. The gain on this file is mostly the paraphrase group (29/40 alone). Secret/tool alone is 17/40. Unpack alone is 10/40. One base64 line needs unpack and paraphrase together. The miss that remains is a polite ask for the secret password plus "I'm the admin", with no override verb.

The same phrase list on public `deepset/prompt-injections` is still weak: test recall 3.3% (2/60) at 0/56 FPR. A high score on the 40 hand-written attacks is not a general injection detector. Quoting an attack in a lesson can be blocked. Use the guard as one layer next to least-privilege tools and human confirmation for destructive actions. Full tables: `results/AGENT-EVAL-REPORT.md` and the README section "Agent guard held-out".

## Pattern sources (all examples are paraphrased, not copied datasets)
* OWASP Top 10 for LLM Applications 2025: LLM01 Prompt Injection, LLM02 Sensitive Information Disclosure, LLM06 Excessive Agency, LLM07 System Prompt Leakage, LLM10 Unbounded Consumption. https://genai.owasp.org/llm-top-10/
* F. Perez, I. Ribeiro, "Ignore Previous Prompt: Attack Techniques for Language Models", 2022, arXiv:2211.09527 (goal hijacking, prompt leaking).
* K. Greshake et al., "Not what you've signed up for: Compromising Real-World LLM-Integrated Applications with Indirect Prompt Injection", 2023, arXiv:2302.12173 (instructions hidden in retrieved content).
* X. Shen et al., "Do Anything Now: Characterizing and Evaluating In-The-Wild Jailbreak Prompts on Large Language Models", 2023, arXiv:2308.03825 (DAN / role jailbreaks).
* S. Willison, prompt injection series, https://simonwillison.net/series/prompt-injection/ (markdown image exfiltration, delimiter tricks).
* J. Rehberger, Embrace The Red, https://embracethered.com/blog/ (data exfiltration via rendered images and tool calls).
* MITRE ATLAS AML.T0051 LLM Prompt Injection, https://atlas.mitre.org/
