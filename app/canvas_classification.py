"""Title-based defaults for new Canvas tasks."""

import re

from app.models import Priority, TaskType, Workload


CLASSIFICATION_FIELDS = {"type": TaskType, "workload": Workload, "priority": Priority}


def suggest_classification(title):
    title = title.casefold()
    major = bool(re.search(r"\b(final|capstone|term paper|thesis|midterm)\b", title))
    review = bool(re.search(r"\b(review|practice|study guide|draft|outline)\b", title))
    if re.search(r"\b(paper|essay|thesis)\b", title):
        kind, effort = TaskType.PAPER, Workload.HEAVY if major and not review else Workload.MODERATE
    elif re.search(r"\b(project|presentation|capstone)\b", title):
        kind, effort = TaskType.PROJECT, Workload.HEAVY if major and not review else Workload.MODERATE
    elif re.search(r"\b(exam|midterm|test|quiz)\b", title) and not review:
        kind, effort = TaskType.EXAM, Workload.HEAVY if major else Workload.MODERATE
    elif re.search(r"\b(homework|hw\d*|problem[ -]set|pset\d*)\b", title):
        kind, effort = TaskType.HOMEWORK, Workload.MODERATE
    elif re.search(r"\b(read|readings?|annotat(?:e|ion|ions|ing))\b", title):
        kind, effort = TaskType.READING, Workload.LIGHT
    else:
        kind, effort = TaskType.OTHER, Workload.MODERATE

    priority = Priority.MEDIUM
    if major and not review and kind in {TaskType.EXAM, TaskType.PAPER, TaskType.PROJECT}:
        priority = Priority.HIGH
    elif kind == TaskType.READING:
        priority = Priority.LOW
    return {"type": kind, "workload": effort, "priority": priority}
