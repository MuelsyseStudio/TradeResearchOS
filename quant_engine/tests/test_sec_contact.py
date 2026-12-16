"""SEC EDGAR requests must carry the user's own contact, never a built-in example address."""

import pytest

from quant_engine.storage.fundamentals_store import SourceError
from quant_engine.storage.importers.us_edgar_fundamentals import sec_user_agent


@pytest.mark.parametrize("value", [None, "", "   ", "no email here", "Jane jane@example.com", "x@example.org"])
def test_sec_contact_missing_or_placeholder_is_refused(monkeypatch, value):
    if value is None:
        monkeypatch.delenv("SRW_SEC_USER_AGENT", raising=False)
    else:
        monkeypatch.setenv("SRW_SEC_USER_AGENT", value)
    with pytest.raises(SourceError):
        sec_user_agent()


def test_sec_contact_from_user_is_used(monkeypatch):
    monkeypatch.setenv("SRW_SEC_USER_AGENT", " Jane Doe jane@yourdomain.test ")
    assert sec_user_agent() == "Jane Doe jane@yourdomain.test"
