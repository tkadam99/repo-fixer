from typing import Literal, TypedDict

from .validators import SignupData, validate_signup


class SignupSuccess(TypedDict):
    ok: Literal[True]
    data: SignupData


class SignupFailure(TypedDict):
    ok: Literal[False]
    error: str


def signup(form: dict[str, str]) -> SignupSuccess | SignupFailure:
    username = form.get("username", "")
    email = form.get("email", "")

    try:
        data = validate_signup(
            username=username,
            email=email,
        )
    except ValueError as error:
        return {
            "ok": False,
            "error": str(error),
        }

    return {
        "ok": True,
        "data": data,
    }
