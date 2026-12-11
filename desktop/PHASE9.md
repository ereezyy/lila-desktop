# Phase 9 — the human interface

What Eddy talks to, what talks back, and where his decisions land. Same run
records as Phase 7, same guard, same orchestrator — this layer turns them into
something a human can act on in five seconds.

```
        his priorities ──┐                     ┌── desktop pill + inbox
   his typed/spoken ask ─┴─> orchestrator ──>──┼── local brief archive (markdown + ndjson)
                            (runs, evidence)   └── Telegram / SMS  (opt-in)
                                   │
                              inbox item: approval · question · result
                                   │
                              his decision ──> guard approval ──> resumed run
```

## 1. Supplying personal context

- `comms/priorities.js` — a small durable list: `{text, scope, weight}` with
  scopes `work | personal | all`. It is injected into the agent's system prompt
  (`HIS STANDING PRIORITIES …`) so a request that serves one gets named, and it
  is stamped onto every brief (`serving: …`). Scope is only claimed when the
  words actually match — otherwise the brief says `unscoped` rather than guessing.
- Memory still carries `source` per entry, and now run-linked facts can cite
  `run:<id>`.

## 2. Delivering verified results

`comms/brief.js` builds one object from the run record — never from the model's
prose:

```
[work] Find the latest failing check on WaveForge PR 143 — done
serving: summarize failing check logs
verified:
  · github_pr_checks — ereezyy/WaveForge#143: 2 failing (ci)
    #143 https://github.com/ereezyy/WaveForge/pull/143
  · github_check_log — run 42767549004 failed log (176197B)
    #42767549004 https://github.com/ereezyy/WaveForge/actions/runs/42767549004
```

Every line comes from a step that actually ran, with the provider's own link or
record id. Blocked and failed steps appear with their reason. A tool that answers
`{error: …}` is now recorded as a failure, not as a verified result — that hole
would have put unverified claims in a brief.

Channels (`comms/channels.js`): desktop, local archive, Telegram, SMS. Each
reports its own status (`verified` / `pending_access`) and fails soft — a dead
channel is a delivery error, never a lost brief.

**Allowlist, not spray:** `LILA_BRIEF_CHANNELS` (default `desktop,file`) decides
where routine briefs go; `LILA_BRIEF_ESCALATE` (default same) decides where
approval/question briefs go. Texting every finished task is spam, so phone
channels are opt-in.

## 3. Collecting approvals

`comms/inbox.js` — one item per decision he owes: `approval`, `question`, or
`result`. Each carries the exact account, destination, and proposed content
pulled from the blocked step's arguments, so approving means "send this text to
#eng", not "trust me".

- Idempotent: a second click returns `alreadyDecided` and never re-executes.
- Expiring: 24 h default; deciding an expired item refuses and says so.
- Durable: `brain/inbox.json`, survives restarts.
- Approve → `guard.grantApproval(tool, 30)` → `orchestrator.resume(runId)`; the
  resumed run is a new record, and idempotent tools (draft, PR, event) still
  refuse to duplicate.

## 4. Communicating priorities both ways

In: priorities steer the brief (`serving:`), the scope tag, and the prompt.
Out: every brief carries the focus line, so a result arrives attached to the
reason it matters. Priorities are editable in the Inbox tab (`add` / `×`), and
removable — nothing becomes a standing rule without him typing it.

## 5. UI

Third tab, **Inbox**: pending decisions with Approve / Deny (styled, one click),
priorities list with add/remove, channel health, and the last verified result.
A badge shows the count. The activity pill flips to `needs your call` when
something is waiting and back to idle when it's clean. `window.api.onBrief`
fires for every brief.

## Verification

```
npm test   39 tests (11 new: brief shape, scope/focus, priority store,
           approval context, idempotent decisions, expiry, failing hooks,
           channel soft-fail, telegram payload, quiet-hours hold, state())
npm run prove   13 scenarios, 0 failures, inside the real Electron process
  PASS brief_from_real_run            run=… verified=2 bytes=387
  PASS brief_delivered_to_channel     desktop|file|telegram|sms → file=latest.md
  PASS approval_roundtrip_idempotent  executed=1 destination=#eng second=approved
  PASS priorities_steer_brief         scope=work focus=summarize failing check logs
```

Live, in the app window (real model, real GitHub, muted TTS):

```
"Find the latest failing check on WaveForge PR 143 and summarize the log."
→ s1 github_pr_checks ok, s2 github_check_log ok (176 KB log, excerpted)
→ spoken: "PR 143's only real failure is the ci job (CodeRabbit is just cancelled,
   no log). Heads up: the log is 176KB and I only got the excerpt, so this is a
   partial read."
→ brief archived to brain/briefs/latest.md, inbox shows RESULT with both links
```

Proof hygiene: `npm run prove` now snapshots and restores `guard.json`
(mode, preApproved, approvals) and runs comms scenarios with phone credentials
stripped, so verification can't leave the control plane permissive or text him.

## Incident (told straight)

The first prove run sent **one SMS** before the allowlist existed: an approval
brief escalated to every verified channel. Twilio returned `failed` (the trial
number isn't verified for that destination), and nothing was sent to his GitHub,
Google, or Slack. Fix: the channel allowlist above, plus credential-stripped
env in the proof harness. Verified afterwards: `sms:pending_access` in proof
output, zero outbound attempts.

## Remaining blockers

1. **Inbound replies are desktop-only.** Telegram/SMS *send* works (opt-in), but
   there is no poller yet, so "approve" has to be clicked in the app. Next step
   is a `getUpdates` loop mapping `/approve <id>` to `comms.decide`.
2. **Google/Microsoft still pending access** — unchanged from Phase 7; the Kevin
   workflow needs `npm run google:auth`.
3. **SharePoint search** not implemented (mail + calendar only).
4. Priorities are keyword-scored, not semantically embedded; a priority phrased
   in different words than the goal won't be matched.
