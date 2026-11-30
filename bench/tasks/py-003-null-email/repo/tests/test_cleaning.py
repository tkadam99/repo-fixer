import pytest

from src.records import clean_record, clean_records, dedupe_by_email
from src.report import summarize
from src.text import clean_text, normalize_email, title_case


def test_clean_text():
    assert clean_text("  Ada   Lovelace\n ") == "Ada Lovelace"


def test_title_case():
    assert title_case("  aDA  lOVElaCE  ") == "Ada Lovelace"


def test_normalize_email():
    assert normalize_email("  ADA@EXAMPLE.NET  ") == "ada@example.net"


def test_normalize_blank_email():
    assert normalize_email("   ") == ""


def test_invalid_email():
    with pytest.raises(ValueError, match="email"):
        normalize_email("example.net")


def test_clean_record_fills_missing_fields():
    assert clean_record({"name": "ada lovelace"}) == {
        "name": "Ada Lovelace",
        "email": "",
        "city": "",
    }


def test_clean_records_skips_records_without_name_or_email():
    records = [{"city": "london"}, {"email": " GRACE@EXAMPLE.NET "}]

    assert clean_records(records) == [
        {"name": "", "email": "grace@example.net", "city": ""},
    ]


def test_dedupe_by_email_keeps_first_record():
    first = {"name": "Ada", "email": "ada@example.net", "city": "London"}
    duplicate = {"name": "Ada L", "email": "ada@example.net", "city": "Paris"}
    other = {"name": "Grace", "email": "grace@example.net", "city": "New York"}

    assert dedupe_by_email([first, duplicate, other]) == [first, other]


def test_summarize_counts_records_and_sorts_cities():
    records = [
        {"name": "Ada", "email": "ada@example.net", "city": "London"},
        {"name": "Grace", "email": "", "city": "Arlington"},
        {"name": "Charles", "email": "", "city": "London"},
        {"name": "Katherine", "email": "k@example.net", "city": ""},
    ]

    assert summarize(records) == {
        "total": 4,
        "with_email": 2,
        "cities": ["Arlington", "London"],
    }


def test_null_email_is_blank():
    assert clean_record({"name": "ada lovelace", "email": None, "city": "london"})[
        "email"
    ] == ""
