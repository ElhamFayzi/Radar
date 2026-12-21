"""Course mapping and task reconciliation shared by Canvas import and refresh."""

import hashlib
from collections import defaultdict
from datetime import datetime, timezone

from app.canvas_classification import CLASSIFICATION_FIELDS, suggest_classification
from app.canvas_feed import FeedError
from app.extensions import db
from app.models import Course, Settings, Task
from app.models.canvas import CanvasConnection, CanvasInboxItem, CanvasSyncRun


HISTORY_LIMIT = 20


def record_sync(trigger, *, totals=None, changes=None, error=None):
    db.session.add(CanvasSyncRun(
        finished_at=datetime.now(timezone.utc).isoformat(),
        trigger=trigger, totals=totals, changes=changes or [], error=error,
    ))
    db.session.flush()
    expired = db.select(CanvasSyncRun.id).order_by(CanvasSyncRun.id.desc()).offset(HISTORY_LIMIT)
    db.session.execute(db.delete(CanvasSyncRun).where(CanvasSyncRun.id.in_(expired)))


def snapshot_id(host, assignments):
    return hashlib.sha256(repr((host, assignments)).encode()).hexdigest()


def _existing_tasks(host):
    return {task.canvas_uid: task for task in Task.query.filter_by(canvas_host=host)}


def preview(host, assignments, mappings):
    existing = _existing_tasks(host)
    courses = {course.id: course for course in Course.query}
    by_name = {course.name: course.id for course in courses.values()}
    manual = defaultdict(list)
    for task in Task.query.filter_by(canvas_uid=None, recurring=False):
        manual[(task.name, task.due_date, task.due_time)].append(
            {"id": task.id, "course_id": task.course_id}
        )
    groups = {}
    for item in assignments:
        suggested = mappings.get(item.course_id, by_name.get(item.course_label, "new"))
        if isinstance(suggested, int) and suggested not in courses:
            suggested = "skip"
        group = groups.setdefault(item.course_id, {
            "id": item.course_id, "label": item.course_label, "mapping": suggested, "assignments": [],
        })
        task = existing.get(item.uid)
        fields = _source_fields(item, task)
        status = "new" if task is None else (
            "changed" if any(getattr(task, field) != value for field, value in fields.items())
            else "unchanged"
        )
        group["assignments"].append({
            "uid": item.uid, "title": item.title, "url": item.url, "status": status,
            "due_date": item.due_date.isoformat(), "due_time": fields["due_time"].strftime("%H:%M"),
            "assumed_time": item.due_at_utc is None and not fields["canvas_time_confirmed"],
            "matches": manual.get((item.title, item.due_date, item.due_time), []) if task is None else [],
            "suggestion": {field: value.value for field, value in suggest_classification(item.title).items()}
            if task is None else None,
        })
    return {"courses": list(groups.values()), "snapshot": snapshot_id(host, assignments)}


def new_assignment_preview(host, assignments, mappings):
    existing = _existing_tasks(host)
    course_ids = set(db.session.scalars(db.select(Course.id)))
    new_items = [
        item for item in assignments
        if item.uid not in existing and mappings.get(item.course_id) in course_ids
    ]
    result = preview(host, new_items, mappings) if new_items else {"courses": []}
    result["snapshot"] = snapshot_id(host, assignments)
    return result


def _source_fields(item, task):
    confirmed = bool(
        task and task.canvas_time_confirmed
        and task.canvas_due_at_utc is None and item.due_at_utc is None
    )
    return {
        "name": item.title, "due_date": item.due_date,
        "due_time": task.due_time if confirmed else item.due_time,
        "canvas_time_confirmed": confirmed,
        "canvas_due_at_utc": item.due_at_utc, "canvas_description": item.description,
        "canvas_url": item.url,
    }


def _deadline(day, time, utc, confirmed):
    return {
        "date": day.isoformat(), "time": time.isoformat(), "utc": utc,
        "assumed_time": utc is None and not confirmed,
    }


def _earlier_deadline(previous, current):
    if previous["utc"] and current["utc"]:
        return datetime.fromisoformat(current["utc"]) < datetime.fromisoformat(previous["utc"])
    return (current["date"], current["time"]) < (previous["date"], previous["time"])


def _update_mapping_alerts(host, labels, mappings, destinations, assignments):
    alerts = {}
    for alert in CanvasInboxItem.query.filter(CanvasInboxItem.course_id.is_not(None)):
        if alert.host == host and alert.course_id in labels:
            alerts[alert.course_id] = alert
        else:
            db.session.delete(alert)
    counts = defaultdict(int)
    for item in assignments:
        counts[item.course_id] += 1
    for course_id, label in labels.items():
        if course_id in destinations or mappings.get(course_id) == "skip":
            if course_id in alerts:
                db.session.delete(alerts[course_id])
        elif course_id not in alerts:
            db.session.add(CanvasInboxItem(
                host=host, course_id=course_id,
                change={"kind": "unmapped", "course": label, "assignment_count": counts[course_id]},
            ))
        elif not alerts[course_id].reviewed:
            alerts[course_id].change = {
                "kind": "unmapped", "course": label, "assignment_count": counts[course_id],
            }


def apply_sync(connection, url, host, assignments, mappings=None, links=None, classifications=None):
    """Stage a single sync. The caller commits the connection and all task writes together."""
    if connection is None:
        connection = CanvasConnection(id=1)
    previous = connection.course_mappings or {}
    if connection.feed_url and connection.feed_url != url:
        previous = {}
    by_id = {}
    for item in assignments:
        by_id.setdefault(item.course_id, item.course_label)
    if mappings is not None and set(mappings) != set(by_id):
        raise FeedError("Choose a Radar course for each Canvas course in the preview.")
    selected = dict(previous)
    if mappings is not None:
        selected.update(mappings)

    by_name = {course.name: course for course in Course.query}
    by_course_id = {course.id: course for course in by_name.values()}
    destinations = {}
    for course_id, label in by_id.items():
        choice = selected.get(course_id)
        if choice == "new" and mappings is not None:
            course = by_name.get(label)
            if course is None:
                course = Course(name=label)
                db.session.add(course)
                db.session.flush()
                by_name[label] = course
            selected[course_id] = course.id
        else:
            course = by_course_id.get(choice) if type(choice) is int else None
            if course is None and mappings is not None and choice != "skip":
                raise FeedError("One of the selected Radar courses no longer exists. Refresh the preview.")
        if course is not None:
            destinations[course_id] = course
    _update_mapping_alerts(host, by_id, selected, destinations, assignments)

    totals = dict(added=0, updated=0, unchanged=0, linked=0, skipped=0, unmapped=0)
    changes = []
    existing = _existing_tasks(host)
    reminder = db.session.scalar(db.select(Settings.default_reminder).limit(1))
    links = dict(links or {})
    classifications = dict(classifications or {})
    for item in assignments:
        course = destinations.get(item.course_id)
        task = existing.get(item.uid)
        link = links.pop(item.uid, None)
        classification = classifications.pop(item.uid, {})
        if link is not None:
            if task is not None or course is None or type(link) is not int:
                raise FeedError("A selected task can no longer be linked. Refresh the preview.")
            task = db.session.get(Task, link)
            if (
                task is None or task.canvas_uid is not None or task.recurring
                or task.course_id != course.id
                or (task.name, task.due_date, task.due_time) != (item.title, item.due_date, item.due_time)
            ):
                raise FeedError("A selected task can no longer be linked. Refresh the preview.")
            totals["linked"] += 1
        if course is None:
            totals["skipped"] += 1
            if selected.get(item.course_id) != "skip":
                totals["unmapped"] += 1
            continue
        fields = _source_fields(item, task)
        deadline = _deadline(item.due_date, fields["due_time"], item.due_at_utc, fields["canvas_time_confirmed"])
        if task is None:
            defaults = suggest_classification(item.title)
            try:
                defaults.update({field: CLASSIFICATION_FIELDS[field](value) for field, value in classification.items()})
            except (AttributeError, KeyError, ValueError):
                raise FeedError("Choose valid classification options for the new assignment.") from None
            task = Task(canvas_host=host, canvas_uid=item.uid, **defaults)
            if reminder is not None:
                task.reminder = reminder
            db.session.add(task)
            totals["added"] += 1
            change = {"kind": "added", "title": item.title, "course": course.name, "deadline": deadline}
            changes.append(change)
            db.session.add(CanvasInboxItem(host=host, assignment_uid=item.uid, change=change))
        elif link is None:
            changed = task.course_id != course.id or any(
                getattr(task, field) != value for field, value in fields.items()
            )
            totals["updated" if changed else "unchanged"] += 1
            previous_deadline = _deadline(
                task.due_date, task.due_time, task.canvas_due_at_utc, task.canvas_time_confirmed,
            )
            if previous_deadline != deadline:
                change = {
                    "kind": "deadline", "title": item.title, "course": course.name,
                    "previous_deadline": previous_deadline, "deadline": deadline,
                }
                changes.append(change)
                if _earlier_deadline(previous_deadline, deadline):
                    db.session.add(CanvasInboxItem(host=host, assignment_uid=item.uid, change=change))
        task.course = course
        task.canvas_host, task.canvas_uid = host, item.uid
        for field, value in fields.items():
            setattr(task, field, value)
    if links:
        raise FeedError("A selected task can no longer be linked. Refresh the preview.")
    if classifications:
        raise FeedError("A selected assignment is missing from the Canvas feed. Refresh the preview.")

    connection.feed_url = url
    connection.course_mappings = selected
    connection.last_synced_at = datetime.now(timezone.utc).isoformat()
    db.session.add(connection)
    return connection, totals, changes
