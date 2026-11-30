import pytest

from haro_agent.identify import identify
from haro_agent.postmark_inbound import PostmarkPayloadError, parse_postmark_payload


def test_sender_is_hardcoded_to_haro_since_upstream_gmail_filter_already_verified_it():
    payload = {"TextBody": "1) Summary: test", "Subject": "s", "MessageID": "abc"}
    email = parse_postmark_payload(payload)
    assert email.sender == "haro@helpareporter.com"
    assert email.sender_name == "HARO"


def test_digest_with_index_marker_is_identified():
    body = (
        "Sponsored content up top\n\n"
        "********* INDEX ***********\n\n"
        "1) Summary: test query\nRequirements: test\n"
    )
    payload = {
        "TextBody": body,
        "Subject": "HARO Queries for August 24, 2026 - Evening Edition",
        "MessageID": "abc",
    }
    email = parse_postmark_payload(payload)
    result = identify(email)
    assert result.is_digest


def test_parses_standard_postmark_payload():
    payload = {
        "TextBody": "1) Summary: test query\nRequirements: test",
        "Subject": "HARO Queries for August 24, 2026 - Evening Edition",
        "MessageID": "abc123",
        "Date": "Mon, 24 Aug 2026 21:00:00 -0400",
    }
    email = parse_postmark_payload(payload)
    assert "1) Summary: test query" in email.body
    assert email.subject == "HARO Queries for August 24, 2026 - Evening Edition"
    assert email.message_id == "postmark:abc123"
    assert email.received_at.year == 2026


def test_falls_back_to_html_body_when_no_text_body():
    payload = {"HtmlBody": "<p>1) Summary: test</p>", "Subject": "s", "MessageID": "abc"}
    email = parse_postmark_payload(payload)
    assert email.body == "<p>1) Summary: test</p>"


def test_falls_back_to_now_on_missing_date():
    payload = {"TextBody": "1) Summary: test", "Subject": "s", "MessageID": "abc"}
    email = parse_postmark_payload(payload)
    assert email.received_at is not None


def test_falls_back_to_now_on_unparseable_date():
    payload = {"TextBody": "1) Summary: test", "Subject": "s", "MessageID": "abc", "Date": "not-a-date"}
    email = parse_postmark_payload(payload)
    assert email.received_at is not None


def test_rejects_payload_missing_body():
    with pytest.raises(PostmarkPayloadError):
        parse_postmark_payload({"Subject": "no body here", "MessageID": "abc"})


def test_rejects_payload_missing_message_id():
    with pytest.raises(PostmarkPayloadError):
        parse_postmark_payload({"TextBody": "1) Summary: test", "Subject": "s"})


def test_rejects_non_dict_payload():
    with pytest.raises(PostmarkPayloadError):
        parse_postmark_payload(["not", "a", "dict"])
