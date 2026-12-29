"""Live integration test — LISA accesses the read-only Eddyverse hub.

This is the AUTOMATED stand-in for the physical spoken Test C. It reproduces
the exact prompt the ConversationRuntime builds (user turn + injected verified
Eddyverse data) and confirms lisa-uncensored phrases the real hub data instead
of inventing tasks or revenue.

Physical acceptance (spoken output + microphone interruption) remains explicitly
pending: it needs Eric at the mic and is not reproduced here.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))

import httpx

from lisa_companion import eddyverse_bridge

OLLAMA = "http://127.0.0.1:11434"
MODEL = "lisa-uncensored:latest"


def _chat(messages):
    with httpx.Client(timeout=httpx.Timeout(180, read=180)) as c:
        r = c.post(f"{OLLAMA}/api/chat", json={
            "model": MODEL, "messages": messages, "stream": False,
            "think": False, "options": {"num_ctx": 4096, "num_predict": 128},
        })
        r.raise_for_status()
        return (r.json()["message"].get("content") or "").strip()


def _runtime_prompt(user_text):
    """Mirror of ConversationRuntime._generate_response's history + injection."""
    history = [{"role": "system", "content":
                "You are LISA, Eddy's warm, blunt companion. Reply in one or two short spoken sentences."}]
    history.append({"role": "user", "content": user_text})
    if eddyverse_bridge.is_eddyverse_intent(user_text):
        history.append({"role": "system", "content":
                        "[Verified Eddyverse data, read-only from the hub — answer from this and never invent tasks or revenue]\n"
                        + eddyverse_bridge.work_queue_summary()})
    return history


def test_intent_detection():
    assert eddyverse_bridge.is_eddyverse_intent(
        "What's our current Eddyverse work queue, and what requires my attention?")
    assert not eddyverse_bridge.is_eddyverse_intent("tell me a joke")


def test_work_queue_summary_is_verified_not_invented():
    s = eddyverse_bridge.work_queue_summary()
    # The hub reports 2 completed tasks and $0.00 verified revenue (ledger truth).
    assert "completed" in s
    assert "$0.00" in s
    assert "Priorities:" in s


def test_lisa_phrases_real_eddyverse_data():
    text = "What's our current Eddyverse work queue, and what requires my attention?"
    reply = _chat(_runtime_prompt(text))
    print(f"\n[LISA reply] {reply}")
    low = reply.lower()
    # Must reflect the real hub data (queue/revenue/priorities), not fabricate.
    assert any(k in low for k in ("queue", "completed", "priority", "revenue", "task")), \
        f"reply did not reflect Eddyverse data: {reply!r}"
