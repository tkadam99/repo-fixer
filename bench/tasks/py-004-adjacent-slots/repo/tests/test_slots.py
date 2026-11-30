import pytest

from src.formatting import format_minutes, format_slot
from src.slots import Slot, contains, overlaps


def test_duration():
    assert Slot(540, 615).duration == 75


@pytest.mark.parametrize(("start", "end"), [(540, 540), (600, 540)])
def test_invalid_slot(start, end):
    with pytest.raises(ValueError, match="start must be before end"):
        Slot(start, end)


def test_partial_overlap():
    assert overlaps(Slot(540, 630), Slot(600, 690))


def test_nested_slots_overlap():
    assert overlaps(Slot(480, 660), Slot(540, 600))


def test_separate_slots():
    assert not overlaps(Slot(540, 600), Slot(630, 690))


def test_identical_slots_overlap():
    assert overlaps(Slot(540, 600), Slot(540, 600))


def test_contains():
    outer = Slot(480, 660)
    assert contains(outer, Slot(540, 600))
    assert not contains(outer, Slot(630, 720))


def test_formatting():
    assert format_minutes(545) == "09:05"
    assert format_slot(Slot(545, 615)) == "09:05-10:15"
