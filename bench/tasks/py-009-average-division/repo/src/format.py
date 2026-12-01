from .report import GradeSummary, Students, class_summary


def format_average(avg: float) -> str:
    return f"{avg:.1f}"


def _render_student(name: str, grades: GradeSummary) -> str:
    average_text = format_average(grades["average"])
    letter = grades["letter"]

    return f"{name}: {average_text} ({letter})"


def render_report(students: Students) -> str:
    summary = class_summary(students)
    lines = [
        _render_student(name, summary[name])
        for name in sorted(summary)
    ]
    return "\n".join(lines)
