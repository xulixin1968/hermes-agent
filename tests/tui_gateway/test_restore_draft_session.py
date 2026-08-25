"""Regression coverage for restoring never-sent desktop tab drafts.

A fresh Desktop tab is intentionally lazy: ``session.create`` returns a stored
key but writes no database row until the first prompt. After a process restart
there is therefore nothing for ``session.resume`` to load, while Desktop still
has the tab and its composer text in localStorage. ``restore_session_id`` lets
Desktop recreate that lazy runtime without changing the draft's local key.
"""

from __future__ import annotations

import pytest

import tui_gateway.server as srv
from hermes_state import SessionDB


DRAFT_ID = "20260825_032826_012255"


@pytest.fixture
def gateway(tmp_path, monkeypatch):
    db = SessionDB(tmp_path / "state.db")
    monkeypatch.setattr(srv, "_get_db", lambda: db)
    monkeypatch.setattr(srv, "_completion_cwd", lambda params=None: str(tmp_path))
    monkeypatch.setattr(srv, "_schedule_agent_build", lambda *args, **kwargs: None)
    monkeypatch.setattr(
        srv, "_schedule_session_cap_enforcement", lambda *args, **kwargs: None
    )
    srv._sessions.clear()

    try:
        yield db
    finally:
        srv._sessions.clear()
        db.close()


def test_session_create_restores_an_unpersisted_draft_under_its_original_key(gateway):
    out = srv._methods["session.create"](
        "r1",
        {
            "cols": 96,
            "restore_session_id": DRAFT_ID,
            "source": "desktop",
        },
    )

    assert "error" not in out, out
    result = out["result"]
    assert result["stored_session_id"] == DRAFT_ID
    assert srv._sessions[result["session_id"]]["session_key"] == DRAFT_ID
    assert gateway.get_session(DRAFT_ID) is None


def test_session_create_rejects_a_malformed_restore_key(gateway):
    out = srv._methods["session.create"](
        "r2",
        {
            "restore_session_id": "../../not-a-session",
            "source": "desktop",
        },
    )

    assert out.get("error", {}).get("code") == 4006
    assert srv._sessions == {}


def test_session_create_will_not_reuse_a_durable_session_key(gateway):
    gateway.create_session(session_id=DRAFT_ID, source="desktop", model="test-model")

    out = srv._methods["session.create"](
        "r3",
        {
            "restore_session_id": DRAFT_ID,
            "source": "desktop",
        },
    )

    assert out.get("error", {}).get("code") == 4090
    assert srv._sessions == {}


def test_session_create_will_not_duplicate_a_live_lazy_key(gateway):
    live = {"profile_home": None, "session_key": DRAFT_ID}
    srv._sessions["already-live"] = live

    out = srv._methods["session.create"](
        "r4",
        {
            "restore_session_id": DRAFT_ID,
            "source": "desktop",
        },
    )

    assert out.get("error", {}).get("code") == 4090
    assert srv._sessions == {"already-live": live}
