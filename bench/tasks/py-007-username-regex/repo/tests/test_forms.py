import pytest

from src.forms import signup


def test_signup_returns_validated_data():
    form = {"username": "sam_2", "email": "sam@example.org"}

    assert signup(form) == {
        "ok": True,
        "data": {"username": "sam_2", "email": "sam@example.org"},
    }


@pytest.mark.parametrize(
    ("form", "message"),
    [
        ({"email": "sam@example.org"}, "invalid username"),
        ({"username": "sam_2"}, "invalid email"),
    ],
)
def test_signup_reports_missing_field(form, message):
    assert signup(form) == {"ok": False, "error": message}
