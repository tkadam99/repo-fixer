from .slots import Slot


def format_minutes(minutes: int) -> str:
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02d}:{minutes:02d}"


def format_slot(slot: Slot) -> str:
    return f"{format_minutes(slot.start)}-{format_minutes(slot.end)}"
