from src.format import format_average, render_report
from src.report import best_student, class_summary, letter_grade


def test_letter_grade_thresholds():
    assert letter_grade(90) == "A"
    assert letter_grade(80) == "B"
    assert letter_grade(70) == "C"
    assert letter_grade(60) == "D"
    assert letter_grade(59) == "F"


def test_class_summary_reports_averages_and_letters():
    students = {"Mina": [80, 90, 100], "Theo": [60, 70, 80]}

    assert class_summary(students) == {
        "Mina": {"average": 90.0, "letter": "A"},
        "Theo": {"average": 70.0, "letter": "C"},
    }


def test_best_student_has_the_highest_average():
    students = {"Theo": [60, 70, 80], "Mina": [90, 90]}

    assert best_student(students) == "Mina"
    assert best_student({}) is None


def test_render_report_sorts_names_and_formats_averages():
    students = {"Theo": [60, 70, 80], "Mina": [90, 90]}

    assert format_average(90.0) == "90.0"
    assert render_report(students) == "Mina: 90.0 (A)\nTheo: 70.0 (C)"
