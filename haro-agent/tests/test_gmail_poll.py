import haro_agent.gmail_poll as gmail_poll


def test_materialize_writes_file_when_env_var_set_and_file_missing(tmp_path, monkeypatch):
    target = tmp_path / "subdir" / "token.json"
    monkeypatch.setenv("TEST_CRED_VAR", '{"refresh_token": "abc"}')
    gmail_poll.materialize_credential_file("TEST_CRED_VAR", str(target))
    assert target.read_text(encoding="utf-8") == '{"refresh_token": "abc"}'


def test_materialize_does_not_overwrite_existing_file(tmp_path, monkeypatch):
    target = tmp_path / "token.json"
    target.write_text("already-refreshed-on-disk", encoding="utf-8")
    monkeypatch.setenv("TEST_CRED_VAR", '{"refresh_token": "stale-from-env"}')
    gmail_poll.materialize_credential_file("TEST_CRED_VAR", str(target))
    assert target.read_text(encoding="utf-8") == "already-refreshed-on-disk"


def test_materialize_noop_when_env_var_unset(tmp_path, monkeypatch):
    target = tmp_path / "token.json"
    monkeypatch.delenv("TEST_CRED_VAR_UNSET", raising=False)
    gmail_poll.materialize_credential_file("TEST_CRED_VAR_UNSET", str(target))
    assert not target.exists()


def test_materialize_noop_when_path_empty(monkeypatch):
    monkeypatch.setenv("TEST_CRED_VAR", "some-content")
    # Must not raise even though path_str is empty - just does nothing.
    gmail_poll.materialize_credential_file("TEST_CRED_VAR", "")


def test_start_background_poller_is_noop_when_disabled(monkeypatch):
    monkeypatch.delenv("GMAIL_POLL_ENABLED", raising=False)
    monkeypatch.setattr(gmail_poll, "_started", False)
    calls = []
    gmail_poll.start_background_poller(lambda: calls.append(1))
    assert not calls
    assert gmail_poll._started is False


def test_start_background_poller_starts_at_most_once(monkeypatch):
    monkeypatch.setenv("GMAIL_POLL_ENABLED", "true")
    monkeypatch.setattr(gmail_poll, "_started", False)
    monkeypatch.setattr(gmail_poll, "materialize_credential_file", lambda *a: None)

    started_threads = []
    real_thread_cls = gmail_poll.threading.Thread

    class FakeThread:
        def __init__(self, *args, **kwargs):
            started_threads.append((args, kwargs))

        def start(self):
            pass

    monkeypatch.setattr(gmail_poll.threading, "Thread", FakeThread)
    try:
        gmail_poll.start_background_poller(lambda: None)
        gmail_poll.start_background_poller(lambda: None)
        assert len(started_threads) == 1
    finally:
        monkeypatch.setattr(gmail_poll.threading, "Thread", real_thread_cls)
        gmail_poll._started = False
