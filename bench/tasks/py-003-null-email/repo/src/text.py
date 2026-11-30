def clean_text(value: str | None) -> str:
    return " ".join(value.split())


def title_case(value: str) -> str:
    return " ".join(word.capitalize() for word in clean_text(value).split())


def normalize_email(value: str) -> str:
    email = value.strip().lower()
    if email and "@" not in email:
        raise ValueError("email must contain @")
    return email
