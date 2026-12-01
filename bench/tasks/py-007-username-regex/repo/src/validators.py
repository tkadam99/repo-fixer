from typing import TypedDict

from .patterns import matches_email, matches_username


class SignupData(TypedDict):
    username: str
    email: str


def validate_username(value: str) -> str:
    if not matches_username(value):
        raise ValueError("invalid username")

    return value


def validate_email(value: str) -> str:
    if not matches_email(value):
        raise ValueError("invalid email")

    return value


def validate_signup(
    username: str,
    email: str,
) -> SignupData:
    verified_username = validate_username(username)
    verified_email = validate_email(email)

    return {
        "username": verified_username,
        "email": verified_email,
    }
