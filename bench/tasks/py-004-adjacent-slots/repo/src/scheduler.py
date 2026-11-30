from .slots import Slot, overlaps


class Scheduler:
    def __init__(self):
        self.bookings: list[Slot] = []

    def conflicts(self, slot: Slot) -> list[Slot]:
        return [booking for booking in self.bookings if overlaps(booking, slot)]

    def book(self, slot: Slot) -> bool:
        if self.conflicts(slot):
            return False
        self.bookings.append(slot)
        return True

    def cancel(self, slot: Slot) -> bool:
        try:
            self.bookings.remove(slot)
        except ValueError:
            return False
        return True

    def free_slots(self, day_start: int, day_end: int) -> list[Slot]:
        free = []
        cursor = day_start
        for booking in sorted(self.bookings, key=lambda slot: slot.start):
            start = max(booking.start, day_start)
            end = min(booking.end, day_end)
            if start >= end:
                continue
            if cursor < start:
                free.append(Slot(cursor, start))
            cursor = max(cursor, end)
        if cursor < day_end:
            free.append(Slot(cursor, day_end))
        return free
