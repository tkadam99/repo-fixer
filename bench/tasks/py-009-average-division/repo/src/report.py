from typing import TypedDict

from .grades import Score, average


Students = dict[str, list[Score]]


class GradeSummary(TypedDict):
    average: float
    letter: str


def letter_grade(avg: float) -> str:
    if avg >= 90:
        return "A"
    if avg >= 80:
        return "B"
    if avg >= 70:
        return "C"
    if avg >= 60:
        return "D"
    return "F"


def class_summary(students: Students) -> dict[str, GradeSummary]:
    summary: dict[str, GradeSummary] = {}

    for name, scores in students.items():
        avg = average(scores)
        summary[name] = {
            "average": avg,
            "letter": letter_grade(avg),
        }

    return summary


def best_student(students: Students) -> str | None:
    return max(
        students,
        key=lambda name: average(students[name]),
        default=None,
    )
