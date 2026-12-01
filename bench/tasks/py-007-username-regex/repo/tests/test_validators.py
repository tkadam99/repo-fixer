import pytest

from src.validators import validate_email, validate_username


@pytest.mark.parametrize("username", ["s_2", "a0123456789_bcde"])
def test_valid_username_is_returned(username):
    assert validate_username(username) == username


@pytest.mark.parametrize("username", ["", "9ab", "Sam", "ab"])
def test_invalid_username_is_rejected(username):
    with pytest.raises(ValueError, match="^invalid username$"):
        validate_username(username)


def test_username_with_trailing_text_is_rejected():
    with pytest.raises(ValueError, match="^invalid username$"):
        validate_username("sam smith")


def test_valid_email_is_returned():
    email = "Sam+orders@example.org"

    assert validate_email(email) == email


def test_email_without_at_sign_is_rejected():
    with pytest.raises(ValueError, match="^invalid email$"):
        validate_email("no-at-sign")
