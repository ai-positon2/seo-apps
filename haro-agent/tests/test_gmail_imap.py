from datetime import datetime, timezone

import pytest

from haro_agent.mailbox.gmail_imap import GmailImapMailbox


class FakeImapConn:
    """Stands in for imaplib.IMAP4_SSL: records calls, returns canned
    (status, data) tuples shaped like the real client."""

    def __init__(self, select_status="OK", search_status="OK", message_ids=(), messages=None):
        self.select_status = select_status
        self.search_status = search_status
        self.message_ids = message_ids
        self.messages = messages or {}
        self.logged_in_as = None
        self.selected_mailbox = None
        self.closed = False
        self.logged_out = False

    def login(self, username, password):
        self.logged_in_as = (username, password)
        return ("OK", [b"logged in"])

    def select(self, mailbox, readonly=False):
        self.selected_mailbox = (mailbox, readonly)
        return (self.select_status, [b"1"])

    def search(self, charset, criteria):
        self.last_search_criteria = criteria
        if self.search_status != "OK":
            return (self.search_status, [None])
        joined = b" ".join(self.message_ids)
        return ("OK", [joined])

    def fetch(self, num, parts):
        raw = self.messages.get(num)
        if raw is None:
            return ("NO", [None])
        return ("OK", [(num, raw)])

    def close(self):
        self.closed = True

    def logout(self):
        self.logged_out = True


def make_mailbox(conn, **kwargs):
    mailbox = GmailImapMailbox(username="demo@example.com", app_password="abcd efgh ijkl mnop", **kwargs)
    mailbox._connect = lambda: conn
    return mailbox


PLAIN_MESSAGE = (
    b"From: HARO <haro@helpareporter.com>\r\n"
    b"Subject: Summary for December 15\r\n"
    b"Message-ID: <abc123@mail.helpareporter.com>\r\n"
    b"Date: Mon, 15 Dec 2026 09:00:00 +0000\r\n"
    b"Content-Type: text/plain; charset=utf-8\r\n"
    b"\r\n"
    b"1. Category: Business\r\nQuery text here.\r\n"
)

MULTIPART_MESSAGE = (
    b"From: HARO <haro@helpareporter.com>\r\n"
    b"Subject: Multipart digest\r\n"
    b"Message-ID: <multi456@mail.helpareporter.com>\r\n"
    b"Date: Mon, 15 Dec 2026 10:00:00 +0000\r\n"
    b'Content-Type: multipart/alternative; boundary="BOUND"\r\n'
    b"\r\n"
    b"--BOUND\r\n"
    b"Content-Type: text/plain; charset=utf-8\r\n"
    b"\r\n"
    b"Plain body wins.\r\n"
    b"--BOUND\r\n"
    b"Content-Type: text/html; charset=utf-8\r\n"
    b"\r\n"
    b"<p>HTML body loses.</p>\r\n"
    b"--BOUND--\r\n"
)

NO_MESSAGE_ID_MESSAGE = (
    b"From: plain@example.com\r\n"
    b"Subject: No Message-ID header\r\n"
    b"Date: Mon, 15 Dec 2026 11:00:00 +0000\r\n"
    b"Content-Type: text/plain; charset=utf-8\r\n"
    b"\r\n"
    b"Body text.\r\n"
)


def test_constructor_requires_credentials(monkeypatch):
    monkeypatch.delenv("GMAIL_IMAP_USER", raising=False)
    monkeypatch.delenv("GMAIL_IMAP_APP_PASSWORD", raising=False)
    with pytest.raises(RuntimeError):
        GmailImapMailbox()


def test_fetch_candidate_emails_parses_plain_text_message():
    conn = FakeImapConn(message_ids=[b"1"], messages={b"1": PLAIN_MESSAGE})
    mailbox = make_mailbox(conn)

    emails = mailbox.fetch_candidate_emails(lookback_hours=24)

    assert len(emails) == 1
    raw_email = emails[0]
    assert raw_email.message_id == "imap:abc123@mail.helpareporter.com"
    assert raw_email.sender == "haro@helpareporter.com"
    assert raw_email.sender_name == "HARO"
    assert raw_email.subject == "Summary for December 15"
    assert "Query text here." in raw_email.body
    assert raw_email.received_at == datetime(2026, 12, 15, 9, 0, tzinfo=timezone.utc)
    assert conn.selected_mailbox == ("INBOX", True)
    assert conn.closed and conn.logged_out


def test_fetch_candidate_emails_prefers_plain_text_in_multipart():
    conn = FakeImapConn(message_ids=[b"2"], messages={b"2": MULTIPART_MESSAGE})
    mailbox = make_mailbox(conn)

    emails = mailbox.fetch_candidate_emails(lookback_hours=24)

    assert len(emails) == 1
    assert emails[0].body.strip() == "Plain body wins."


def test_message_id_falls_back_to_sequence_number_when_missing():
    conn = FakeImapConn(message_ids=[b"3"], messages={b"3": NO_MESSAGE_ID_MESSAGE})
    mailbox = make_mailbox(conn)

    emails = mailbox.fetch_candidate_emails(lookback_hours=24)

    assert emails[0].message_id == "imap:3"


def test_select_failure_raises():
    conn = FakeImapConn(select_status="NO")
    mailbox = make_mailbox(conn)

    with pytest.raises(RuntimeError):
        mailbox.fetch_candidate_emails(lookback_hours=24)


def test_search_failure_returns_empty_list():
    conn = FakeImapConn(search_status="NO")
    mailbox = make_mailbox(conn)

    assert mailbox.fetch_candidate_emails(lookback_hours=24) == []


def test_custom_label_is_selected_instead_of_inbox():
    conn = FakeImapConn(message_ids=[], messages={})
    mailbox = make_mailbox(conn, label="HARO")

    mailbox.fetch_candidate_emails(lookback_hours=24)

    assert conn.selected_mailbox == ("HARO", True)
