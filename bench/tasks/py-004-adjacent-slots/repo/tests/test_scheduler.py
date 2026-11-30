from src.scheduler import Scheduler
from src.slots import Slot


def test_book_separate_slot():
    scheduler = Scheduler()
    first = Slot(540, 600)
    second = Slot(630, 690)

    assert scheduler.book(first)
    assert scheduler.book(second)
    assert scheduler.bookings == [first, second]


def test_book_conflicting_slot():
    scheduler = Scheduler()
    existing = Slot(540, 630)

    assert scheduler.book(existing)
    assert not scheduler.book(Slot(600, 690))
    assert scheduler.bookings == [existing]


def test_conflicts():
    scheduler = Scheduler()
    first = Slot(540, 600)
    second = Slot(660, 720)

    assert scheduler.book(first)
    assert scheduler.book(second)
    assert scheduler.book(Slot(780, 840))
    assert scheduler.conflicts(Slot(560, 700)) == [first, second]


def test_cancel():
    scheduler = Scheduler()
    slot = Slot(540, 600)

    assert scheduler.book(slot)
    assert scheduler.cancel(slot)
    assert not scheduler.cancel(slot)
    assert scheduler.bookings == []


def test_free_slots():
    scheduler = Scheduler()
    assert scheduler.book(Slot(690, 780))
    assert scheduler.book(Slot(420, 510))
    assert scheduler.book(Slot(570, 630))

    gaps = scheduler.free_slots(480, 750)
    assert [(gap.start, gap.end) for gap in gaps] == [(510, 570), (630, 690)]


def test_back_to_back_booking_is_allowed():
    scheduler = Scheduler()
    assert scheduler.book(Slot(540, 600))
    assert scheduler.book(Slot(600, 660))
    assert scheduler.book(Slot(480, 540))
