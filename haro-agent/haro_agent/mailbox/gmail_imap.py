"""Alternative Gmail adapter: plain IMAP + an App Password, instead of the
Google Cloud Console OAuth app that mailbox/gmail.py needs.

Why this exists: the OAuth path requires creating a Cloud Console project,
configuring an OAuth consent screen, and registering the account as a test
user before any token can be minted - steps a Google Workspace admin can
block outright for an institutional account. IMAP + an App Password needs
none of that. The account owner only has to turn on 2-Step Verification (if
not already on) and generate an App Password themselves at
https://myaccount.google.com/apppasswords, then hand that single 16-character
string to this app. It is a scoped, single-purpose, independently revocable
credential - not the real account password, and no 2FA code ever passes
through this app.

Needs only the standard library (imaplib/email) - no extra dependencies.

Read-only by construction even though IMAP has no scope system the way
Gmail API OAuth does: this adapter only ever calls SELECT(readonly=True),
SEARCH, and FETCH - never STORE/EXPUNGE/COPY/DELETE (spec §1, 'never send'
guarantee)."""
from __future__ import annotations

import email as email_module
import imaplib
import os
from datetime import datetime, timedelta, timezone
from email.message import Message
from email.utils import parsedate_to_datetime
from typing import List

from ..emailutil import split_name_addr
from ..models import RawEmail
from .base import MailboxAdapter

IMAP_HOST = "imap.gmail.com"


class GmailImapMailbox(MailboxAdapter):
    def __init__(
        self,
        username: str | None = None,
        app_password: str | None = None,
        label: str | None = None,
    ):
        self.username = username or os.environ.get("GMAIL_IMAP_USER")
        self.app_password = app_password or os.environ.get("GMAIL_IMAP_APP_PASSWORD")
        self.label = label if label is not None else os.environ.get("GMAIL_IMAP_LABEL", "")
        if not self.username or not self.app_password:
            raise RuntimeError(
                "Set GMAIL_IMAP_USER and GMAIL_IMAP_APP_PASSWORD before using "
                "--source gmail_imap."
            )

    def _connect(self) -> imaplib.IMAP4_SSL:
        conn = imaplib.IMAP4_SSL(IMAP_HOST)
        conn.login(self.username, self.app_password)
        return conn

    def fetch_candidate_emails(self, lookback_hours: int) -> List[RawEmail]:
        conn = self._connect()
        try:
            mailbox = self.label or "INBOX"
            status, _ = conn.select(mailbox, readonly=True)
            if status != "OK":
                raise RuntimeError(f"Could not select IMAP mailbox {mailbox!r}")

            since = datetime.now(timezone.utc) - timedelta(hours=lookback_hours)
            status, data = conn.search(None, f'(SINCE "{since.strftime("%d-%b-%Y")}")')
            if status != "OK" or not data or not data[0]:
                return []

            emails = []
            for num in data[0].split():
                status, msg_data = conn.fetch(num, "(RFC822)")
                if status != "OK" or not msg_data or not msg_data[0]:
                    continue
                raw_email = self._to_raw_email(msg_data[0][1], message_id_fallback=num.decode())
                # SINCE is date-only (no time-of-day), so re-filter precisely.
                if raw_email.received_at >= since:
                    emails.append(raw_email)
            return emails
        finally:
            try:
                conn.close()
            except imaplib.IMAP4.error:
                pass
            conn.logout()

    @staticmethod
    def _extract_body(msg: Message) -> str:
        if not msg.is_multipart():
            payload = msg.get_payload(decode=True)
            if payload is None:
                return msg.get_payload() or ""
            charset = msg.get_content_charset() or "utf-8"
            return payload.decode(charset, errors="replace")

        plain, html = "", ""
        for part in msg.walk():
            if part.get_content_maintype() == "multipart":
                continue
            if "attachment" in str(part.get("Content-Disposition") or ""):
                continue
            payload = part.get_payload(decode=True)
            if payload is None:
                continue
            charset = part.get_content_charset() or "utf-8"
            text = payload.decode(charset, errors="replace")
            if part.get_content_type() == "text/plain" and not plain:
                plain = text
            elif part.get_content_type() == "text/html" and not html:
                html = text
        return plain or html

    @classmethod
    def _to_raw_email(cls, raw_bytes: bytes, message_id_fallback: str) -> RawEmail:
        msg = email_module.message_from_bytes(raw_bytes)
        sender_name, sender = split_name_addr(msg.get("From", ""))

        header_message_id = (msg.get("Message-ID") or "").strip().strip("<>")
        message_id = "imap:" + (header_message_id or message_id_fallback)

        received_at = None
        date_header = msg.get("Date")
        if date_header:
            try:
                received_at = parsedate_to_datetime(date_header)
            except (TypeError, ValueError):
                received_at = None
        if received_at is None:
            received_at = datetime.now(timezone.utc)
        elif received_at.tzinfo is None:
            received_at = received_at.replace(tzinfo=timezone.utc)

        return RawEmail(
            message_id=message_id,
            sender=sender,
            sender_name=sender_name,
            subject=msg.get("Subject", "") or "",
            received_at=received_at,
            body=cls._extract_body(msg),
        )
