"""Eddyverse bridge — read-only access to the authoritative Eddyverse hub for LISA.

LISA owns voice (ASR/AEC/interruption/speech); the Eddyverse hub owns work
state, priorities, approvals and the receipt ledger. This bridge lets LISA READ
the hub through its own API (``Hub.state()``) — it does NOT duplicate the hub's
logic and never mutates the ledger or approval files.
"""
from __future__ import annotations

import sys
from pathlib import Path

_EDDYVERSE_DIR = Path(r"D:\hermes-work\eddyverse")
if str(_EDDYVERSE_DIR) not in sys.path:
    sys.path.insert(0, str(_EDDYVERSE_DIR))

from eddyverse import Hub  # noqa: E402  (imported after sys.path insert)

# Keywords that signal a read-only Eddyverse query (work queue / status).
INTENT_KEYWORDS = (
    "work queue", "queue", "requires my attention", "needs my attention",
    "what's pending", "whats pending", "pending", "priorities", "priority",
    "revenue", "eddyverse", "task status", "work status", "what's the status",
    "how much have we made", "verified revenue", "what needs doing",
)


def read_state() -> dict:
    """Read-only snapshot of the Eddyverse hub (never mutates anything)."""
    return Hub.from_env().state()


def work_queue_summary() -> str:
    """Compact natural-language summary of the current Eddyverse work queue.

    Honest by construction: it reports only what the ledger/hub can prove, and
    says so when a source is unavailable rather than inventing a zero.
    """
    state = read_state()
    results = state.get("results", {})
    tasks = results.get("tasks", {}) or {}
    pending_approvals = state.get("approvals_pending", []) or []
    priorities = state.get("priorities", []) or []
    rev = results.get("realized_revenue_usd")

    lines = []

    # Work queue = autonomy ledger task status counts.
    if results.get("available") is False:
        lines.append("Work ledger is not available — nothing to report (not a zero).")
    elif results.get("error"):
        lines.append(f"Work ledger unreadable: {results['error']}")
    elif tasks:
        lines.append("Work queue by status: " + ", ".join(f"{v} {k}" for k, v in sorted(tasks.items())))
    else:
        lines.append("Work queue: no tasks recorded.")

    # Verified revenue — only what the ledger proves.
    if rev is not None:
        lines.append(f"Verified revenue: ${rev:,.2f}")
    elif results.get("note"):
        lines.append(f"Revenue: {results['note']}")
    else:
        lines.append("Revenue: unavailable.")

    # Pending approvals = what actually requires Eddy's attention.
    if pending_approvals:
        items = "; ".join(
            f"{a.get('action', 'action')} ({a.get('subject') or a.get('detail') or 'no subject'})"
            for a in pending_approvals
        )
        lines.append(f"Requires attention (pending approvals): {items}.")
    else:
        lines.append("No pending approvals require attention.")

    # Priorities.
    if priorities:
        lines.append("Priorities: " + "; ".join(p.get("text", "") for p in priorities if p.get("text")))

    return "\n".join(lines)


def is_eddyverse_intent(text: str) -> bool:
    t = (text or "").lower()
    return any(k in t for k in INTENT_KEYWORDS)
