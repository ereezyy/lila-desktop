# Jules harness — harvest notes (for the companion)

Source: `C:\Users\User\AgentSwarm` — "The Syndicate" swarm. Jules is the **Google
Jules coding-agent API** (`jules.googleapis.com/v1alpha`) driven by an autonomous
self-healing orchestrator. Harvested as a *pattern* reference; the companion uses its
local model (Ollama) in the "fixer" role instead of the Google API.

Files copied in: `jules_orchestrator.js`, `jules_bridge.py`, `jules_memory.json`,
`test_jules_bridge.py`.

## Reusable patterns → companion gaps

| Jules pattern (src) | Companion gap it fills |
|---|---|
| Bounded autonomy budget — `DAILY_LIMIT=5/24h`, resets on new day, fail-open (`jules_orchestrator.js:26-56`) | "recurring jobs with a run limit" (spec §3) — TaskQueue has no scheduler |
| Telemetry-triggered work — crash-loop (>5 restarts) + latency opportunity (`jules_orchestrator.js:65-105`) | "autonomous task completion within authorized boundaries" |
| Verify-before-commit — auto-approve only when session `SUCCEEDED` AND a PR exists (`jules_orchestrator.js:137-156`) | "avoid duplicate/unsafe actions" (spec §1) |
| Periodic self-report — every 32 min, send events + attempted fixes → suggest new fixes (`jules_orchestrator.js:174-200`) | "suggest better routines from repeated work" (spec §3) |
| Persistent lesson memory injected into every session (`jules_bridge.py:35-41`, `jules_memory.json`) | "learning from verified experience" — companion already has `memory.js` lessons; this adds session-injection discipline |

## What the companion already has (don't duplicate)
`guard.js` (budget, approvals), `runstore.js` (durable runs + reconcile),
`selfimprove.js` (measured keep/revert), `memory.js` (lessons + consolidation).

## Harvest action
Port the **bounded autonomy scheduler** into the companion: a loop that (1) runs on a
daily cap, (2) triggers on repeated-failure / opportunity signals from `runstore`,
(3) verifies outcomes before reporting them done (reuse `registry` verify()), (4) emits
a periodic self-review that proposes routines (gated for user approval), (5) injects
`memory.js` lessons into every turn. Not yet implemented — this note is the map.
