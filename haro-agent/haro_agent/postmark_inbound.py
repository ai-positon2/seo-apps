"""Converts a Postmark inbound-webhook payload into a RawEmail, so the
/webhook/inbound-email-postmark route (webapp.py) can feed it through the exact
same identify/parse/filter/score pipeline as the CloudMailin webhook, the
Mailparser/Zapier webhook, and the polling mailbox adapters.

Payload shape per https://postmarkapp.com/developer/webhooks/inbound-webhook :
  {"From": "sender@example.com", "FromName": "...", "Subject": "...",
   "MessageID": "...", "Date": "Thu, 5 Jun 2026 15:16:02 -0400",
   "TextBody": "...", "HtmlBody": "...", ...}
Postmark does genuine MIME parsing of the real forwarded message (unlike
Mailparser's point-and-click field templates), so TextBody/Subject are the
real digest content - no received_at-derived fallback needed for those.

sender/sender_name are still hardcoded to HARO's own address rather than
extracted from From/FromName, for the same reason as mailparser_inbound.py: a
genuine Gmail auto-forward (via a filter's 'Forward it' action) does not
reliably surface the original sender the way a manual 'Fwd:' compose does, and
identify.py's sender check has no reliable fallback for that case. This is
safe here specifically because the Gmail filter feeding this Postmark inbound
stream is itself scoped to from:(haro@helpareporter.com) - anything that
reaches this inbox has already been sender-verified upstream by Gmail's own
filter.
"""
from __future__ import annotations

from datetime import datetime, timezone
from email.utils import parsedate_to_datetime


class PostmarkPayloadError(ValueError):
    pass


def parse_postmark_payload(data: dict):
    from .models import RawEmail

    if not isinstance(data, dict):
        raise PostmarkPayloadError("Payload is not a JSON object")

    body = data.get("TextBody") or data.get("HtmlBody") or ""
    subject = data.get("Subject") or ""
    if not body:
        raise PostmarkPayloadError("Payload has no 'TextBody' or 'HtmlBody' field")

    message_id = data.get("MessageID") or ""
    if not message_id:
        raise PostmarkPayloadError("Payload has no 'MessageID' field")

    date_header = data.get("Date")
    received_dt = None
    if date_header:
        try:
            received_dt = parsedate_to_datetime(date_header)
        except (TypeError, ValueError):
            received_dt = None
    if received_dt is None:
        received_dt = datetime.now(timezone.utc)
    elif received_dt.tzinfo is None:
        received_dt = received_dt.replace(tzinfo=timezone.utc)

    return RawEmail(
        message_id="postmark:" + message_id,
        sender="haro@helpareporter.com",
        sender_name="HARO",
        subject=subject,
        received_at=received_dt,
        body=body,
    )
