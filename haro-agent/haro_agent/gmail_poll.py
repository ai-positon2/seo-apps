"""Background poller for the Gmail OAuth polling path (mailbox/gmail.py) on a
dedicated demo Gmail account - this replaces CloudMailin/Mailparser/Zapier/
Postmark push-webhook ingestion with direct Gmail API reads, so there's no
third-party mail-parsing SaaS left in the loop to silently hit a task/plan
limit and go dark the way Mailparser.io and the Zapier Zap both did.

Runs as a daemon thread inside the single gunicorn worker (the Procfile has no
--workers flag, so there's exactly one process) rather than a second Railway
service/cron job - one app, one deployment, one set of env vars. If this is
ever scaled to multiple workers, each would run its own poller; that's wasted
duplicate work but not incorrect, since run_pipeline's state is idempotent per
Gmail message id.

The OAuth client secret and refresh token are materialized onto disk (the
persistent volume path pointed to by GOOGLE_OAUTH_CLIENT_SECRET_FILE/
GMAIL_TOKEN_FILE) from one-time env vars (GOOGLE_OAUTH_CLIENT_SECRET_JSON,
GMAIL_TOKEN_JSON) on first boot only, if those files don't already exist -
after that, mailbox/gmail.py's own refresh-and-rewrite logic keeps the
on-disk token current across restarts/redeploys without the env vars being
touched again.
"""
from __future__ import annotations

import os
import sys
import threading
import time
from pathlib import Path
from typing import Callable

_started = False
_lock = threading.Lock()


def materialize_credential_file(env_var: str, path_str: str) -> None:
    """Writes the env var's content to path_str, but only if the env var is
    set AND the file doesn't already exist - never overwrites a token file
    that mailbox/gmail.py has since refreshed on disk."""
    if not path_str:
        return
    content = os.environ.get(env_var)
    if not content:
        return
    path = Path(path_str)
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    print(f"[gmail-poll] wrote {env_var} to {path} (first boot only)", file=sys.stderr)


def _poll_loop(config_factory: Callable, interval_hours: float) -> None:
    from .pipeline import run_pipeline

    while True:
        try:
            result = run_pipeline(config_factory())
            print(
                f"[gmail-poll] run complete: digests_processed={result.digests_processed} "
                f"matches={len(result.summary.matches)}",
                file=sys.stderr,
            )
        except Exception as exc:
            # A single bad poll (expired token, transient Gmail API error) must
            # not kill the loop - the next tick retries from scratch.
            print(f"[gmail-poll] run failed: {exc}", file=sys.stderr)
        time.sleep(max(1.0, interval_hours) * 3600)


def start_background_poller(config_factory: Callable) -> None:
    """Starts the poller thread at most once per process. No-op unless
    GMAIL_POLL_ENABLED is set truthy - off by default so tests and any
    webhook-only deployment don't spawn it."""
    global _started
    if os.environ.get("GMAIL_POLL_ENABLED", "").strip().lower() not in ("1", "true", "yes"):
        return

    with _lock:
        if _started:
            return
        _started = True

    materialize_credential_file(
        "GOOGLE_OAUTH_CLIENT_SECRET_JSON", os.environ.get("GOOGLE_OAUTH_CLIENT_SECRET_FILE", "")
    )
    materialize_credential_file("GMAIL_TOKEN_JSON", os.environ.get("GMAIL_TOKEN_FILE", "gmail_token.json"))

    interval_hours = float(os.environ.get("GMAIL_POLL_INTERVAL_HOURS", "3"))
    thread = threading.Thread(
        target=_poll_loop, args=(config_factory, interval_hours), daemon=True, name="gmail-poll"
    )
    thread.start()
    print(f"[gmail-poll] background poller started, interval={interval_hours}h", file=sys.stderr)
