import pytest

from app.canvas_feed import FeedError
from app.extensions import db
from app.models.canvas import CanvasConnection
from tests.conftest import make_task


FEED_URL = "https://example.instructure.com/feeds/calendars/private.ics"


def assignment(id, start, title, course=7, label="CS 101"):
    return (
        "BEGIN:VEVENT\r\n"
        f"UID:event-assignment-{id}\r\n"
        f"DTSTART{start}\r\n"
        f"SUMMARY:{title} [{label}]\r\n"
        "DESCRIPTION:Plain text\\nSecond line\r\n"
        "URL;VALUE=URI:https://example.instructure.com/calendar?include_contexts=\r\n"
        f" course_{course}#assignment_{id}\r\n"
        "X-ALT-DESC;FMTTYPE=text/html:<script>ignored()</script>\r\n"
        "END:VEVENT\r\n"
    )


def calendar(*entries):
    return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + "".join(entries) + "END:VCALENDAR\r\n"


@pytest.fixture
def feed(monkeypatch):
    state = {"content": calendar(
        assignment(1, ":20261108T045900Z", "Quiz"),
        assignment(2, ";VALUE=DATE;VALUE=DATE:20261109", "Reading"),
        "BEGIN:VEVENT\r\nUID:event-calendar-event-42\r\nEND:VEVENT\r\n",
    )}

    def fetch(url):
        assert url == FEED_URL
        if state.get("failed"):
            raise FeedError("Could not read the calendar from Canvas.")
        return state["content"]

    monkeypatch.setattr("app.routes.canvas.fetch_feed", fetch)
    return state


def confirm(client, mappings, links=None):
    preview = client.post("/api/canvas/preview", json={"feed_url": FEED_URL})
    assert preview.status_code == 200
    response = client.post("/api/canvas/sync", json={
        "feed_url": FEED_URL, "snapshot": preview.json["snapshot"],
        "mappings": mappings, "links": links or {},
    })
    assert response.status_code == 200, response.json
    return response.json


def test_canvas_import_refresh_and_failed_fetch(client, feed):
    preview = client.post("/api/canvas/preview", json={"feed_url": FEED_URL}).json
    assert client.get("/api/tasks").json == []
    assert client.get("/api/courses").json == []
    assert preview["courses"][0]["assignments"][0]["due_date"] == "2026-11-07"
    assert preview["courses"][0]["assignments"][0]["due_time"] == "23:59"
    assert confirm(client, {"7": "new"})["added"] == 2
    response = client.post("/api/canvas/sync", json={})
    assert response.json["unchanged"] == 2
    tasks = {task["name"]: task for task in client.get("/api/tasks").json}
    assert tasks["Reading"]["canvas"]["assumed_time"] is True
    assert tasks["Quiz"]["canvas"]["description"] == "Plain text\nSecond line"
    task_url = f"/api/tasks/{tasks['Quiz']['id']}"
    assert client.patch(task_url, json={"notes": "Local notes", "status": "Done"}).status_code == 200
    assert client.patch(task_url, json={"work_date": "2026-11-06", "work_minutes": 90}).status_code == 200
    plan = client.post(f"{task_url}/work-blocks", json={"work_date": "2026-11-08", "work_minutes": 45}).json

    feed["content"] = calendar(
        assignment(1, ":20261110T120000Z", "Revised quiz"),
        assignment(3, ":20261111T120000Z", "New assignment"),
        assignment(4, ":20261112T120000Z", "Other course", course=8),
    )
    response = client.post("/api/canvas/sync", json={})
    assert (response.json["added"], response.json["updated"], response.json["unmapped"]) == (1, 1, 1)
    updated = client.get(task_url).json
    assert (updated["name"], updated["due_date"], updated["due_time"]) == ("Revised quiz", "2026-11-10", "07:00")
    assert (updated["notes"], updated["status"]) == ("Local notes", "Done")
    assert (updated["work_date"], updated["work_minutes"]) == ("2026-11-06", 90)
    assert updated["work_blocks"] == plan["work_blocks"]
    assert len(client.get("/api/tasks").json) == 3
    status = client.get("/api/canvas").json
    assert "feed_url" not in status
    feed["failed"] = True
    assert client.post("/api/canvas/sync", json={}).status_code == 400
    assert client.get("/api/canvas").json == status
    assert client.get(task_url).json == updated


def test_confirmed_canvas_time_survives_date_only_sync_and_yields_to_exact_time(client, feed):
    confirm(client, {"7": "new"})
    tasks = {task["name"]: task for task in client.get("/api/tasks").json}
    reading = f"/api/tasks/{tasks['Reading']['id']}"
    quiz = f"/api/tasks/{tasks['Quiz']['id']}"
    assert client.patch(quiz, json={"due_time": "18:30"}).status_code == 400
    assert client.patch(reading, json={"due_time": "30:15"}).status_code == 400
    assert client.patch(reading, json={"due_date": "2026-11-11", "due_time": "18:30"}).status_code == 400

    confirmed = client.patch(reading, json={"due_time": "23:59"}).json
    assert confirmed["canvas"]["date_only"] is True
    assert confirmed["canvas"]["assumed_time"] is False
    changed = client.patch(reading, json={"due_time": "18:30"}).json
    assert changed["due_time"] == "18:30"
    assert client.post("/api/canvas/sync", json={}).json["unchanged"] == 2
    preview = client.post("/api/canvas/preview", json={}).json["courses"][0]["assignments"]
    preview_reading = next(item for item in preview if item["title"] == "Reading")
    assert (preview_reading["due_time"], preview_reading["assumed_time"], preview_reading["status"]) == (
        "18:30", False, "unchanged",
    )

    feed["content"] = calendar(assignment(2, ";VALUE=DATE:20261110", "Reading"))
    assert client.post("/api/canvas/sync", json={}).json["updated"] == 1
    shifted = client.get(reading).json
    assert (shifted["due_date"], shifted["due_time"], shifted["canvas"]["assumed_time"]) == (
        "2026-11-10", "18:30", False,
    )
    deadline = client.get("/api/canvas/history").json[0]["changes"][0]["deadline"]
    assert deadline["assumed_time"] is False

    feed["content"] = calendar(assignment(2, ":20261110T200000Z", "Reading"))
    assert client.post("/api/canvas/sync", json={}).json["updated"] == 1
    exact = client.get(reading).json
    assert (exact["due_time"], exact["canvas"]["date_only"], exact["canvas"]["assumed_time"]) == (
        "15:00", False, False,
    )
    feed["content"] = calendar(assignment(2, ";VALUE=DATE:20261110", "Reading"))
    assert client.post("/api/canvas/sync", json={}).json["updated"] == 1
    fallback = client.get(reading).json
    assert (fallback["due_time"], fallback["canvas"]["assumed_time"]) == ("23:59", True)


def test_canvas_links_existing_task_and_rejects_stale_preview(client, course, feed):
    task = make_task(client, course["id"], name="Quiz", due_date="2026-11-07", due_time="23:59",
                     notes="Keep me").json
    first = client.post("/api/canvas/preview", json={"feed_url": FEED_URL}).json
    feed["content"] += "\r\n"
    feed["content"] = feed["content"].replace("Reading", "Revised reading")
    response = client.post("/api/canvas/sync", json={
        "feed_url": FEED_URL, "snapshot": first["snapshot"], "mappings": {"7": course["id"]},
    })
    assert response.status_code == 400
    assert len(client.get("/api/tasks").json) == 1
    result = confirm(client, {"7": course["id"]}, {"event-assignment-1": task["id"]})
    assert (result["linked"], result["added"]) == (1, 1)
    assert client.get(f"/api/tasks/{task['id']}").json["notes"] == "Keep me"


def test_automatic_sync_requires_opt_in(client, feed):
    assert client.patch("/api/canvas", json={"auto_sync": True}).status_code == 400
    assert confirm(client, {"7": "new"})["auto_sync"] is False
    feed["content"] = calendar(assignment(3, ":20261111T120000Z", "New assignment"))
    assert client.post("/api/canvas/sync", json={"automatic": True}).json["paused"] is True
    assert len(client.get("/api/tasks").json) == 2

    assert client.patch("/api/canvas", json={"auto_sync": True}).json["auto_sync"] is True
    assert client.post("/api/canvas/sync", json={"automatic": True}).json["added"] == 1

    assert client.patch("/api/canvas", json={"auto_sync": False}).json["auto_sync"] is False
    feed["failed"] = True
    assert client.post("/api/canvas/sync", json={"automatic": True}).json["paused"] is True


def test_history_records_changes_and_failures_without_saving_feed_link(client, feed):
    confirm(client, {"7": "new"})
    client.patch("/api/canvas", json={"auto_sync": True})
    feed["content"] = calendar(
        assignment(1, ":20261110T120000Z", "Quiz"),
        assignment(3, ";VALUE=DATE:20261111", "New reading"),
    )
    assert client.post("/api/canvas/sync", json={"automatic": True}).status_code == 200
    feed["failed"] = True
    assert client.post("/api/canvas/sync", json={}).status_code == 400
    response = client.get("/api/canvas/history")
    failed, automatic, imported = response.json
    assert failed["trigger"] == "manual"
    assert failed["error"] == "Could not read the calendar from Canvas."
    assert failed["changes"] == []
    assert automatic["trigger"] == "automatic"
    moved, added = automatic["changes"]
    assert moved["kind"] == "deadline"
    assert moved["previous_deadline"]["date"] == "2026-11-07"
    assert moved["deadline"]["time"] == "07:00:00"
    assert added["title"] == "New reading"
    assert added["deadline"]["utc"] is None
    assert imported["totals"]["added"] == 2
    assert FEED_URL not in response.get_data(as_text=True)


def test_disconnect_removes_connection_and_preserves_tasks_and_history(client, feed):
    confirm(client, {"7": "new"})
    client.patch("/api/canvas", json={"auto_sync": True})
    task = client.get("/api/tasks").json[0]
    client.patch(f"/api/tasks/{task['id']}", json={"notes": "Keep this"})
    history = client.get("/api/canvas/history").json
    disconnected = client.delete("/api/canvas")
    assert disconnected.status_code == 200
    assert disconnected.json["connected"] is False
    assert disconnected.json["auto_sync"] is False
    assert db.session.get(CanvasConnection, 1) is None
    assert client.post("/api/canvas/sync", json={"automatic": True}).json["paused"] is True
    assert client.post("/api/canvas/sync", json={}).status_code == 400
    assert client.get("/api/canvas/history").json == history
    assert client.get(f"/api/tasks/{task['id']}").json["notes"] == "Keep this"
    assert confirm(client, {"7": "new"})["unchanged"] == 2
    assert len(client.get("/api/tasks").json) == 2


def test_canvas_classification_suggestions_overrides_and_sync(client, feed):
    feed["content"] = calendar(
        assignment(1, ":20261110T120000Z", "Final research paper"),
        assignment(2, ":20261110T120000Z", "Weekly math problem set"),
        assignment(3, ":20261110T120000Z", "Assigned reading"),
        assignment(4, ":20261110T120000Z", "Final exam review"),
    )
    preview = client.post("/api/canvas/preview", json={"feed_url": FEED_URL}).json
    suggestions = [item["suggestion"] for item in preview["courses"][0]["assignments"]]
    assert suggestions == [
        {"type": "Paper", "workload": "Heavy", "priority": "High"},
        {"type": "Homework", "workload": "Moderate", "priority": "Medium"},
        {"type": "Reading", "workload": "Light", "priority": "Low"},
        {"type": "Other", "workload": "Moderate", "priority": "Medium"},
    ]
    payload = {"feed_url": FEED_URL, "snapshot": preview["snapshot"], "mappings": {"7": "new"}}
    assert client.post("/api/canvas/sync", json={
        **payload, "classifications": {"event-assignment-1": {"priority": "invalid"}},
    }).status_code == 400
    assert client.get("/api/tasks").json == []
    assert client.get("/api/courses").json == []
    assert client.post("/api/canvas/sync", json={
        **payload, "classifications": {"event-assignment-1": {"priority": "Medium"}},
    }).status_code == 200
    feed["content"] = calendar(
        assignment(1, ":20261111T120000Z", "Updated reading"),
        assignment(5, ":20261112T120000Z", "Final exam"),
    )
    client.patch("/api/canvas", json={"auto_sync": True})
    assert client.post("/api/canvas/sync", json={"automatic": True}).json["added"] == 1
    tasks = {task["name"]: task for task in client.get("/api/tasks").json}
    assert (tasks["Updated reading"]["type"], tasks["Updated reading"]["priority"]) == ("Paper", "Medium")
    assert (tasks["Final exam"]["type"], tasks["Final exam"]["workload"], tasks["Final exam"]["priority"]) == (
        "Exam", "Heavy", "High",
    )


def test_manual_sync_can_preview_and_accept_defaults(client, feed):
    confirm(client, {"7": "new"})
    feed["content"] = calendar(
        assignment(3, ":20261112T120000Z", "Final exam"),
        assignment(4, ":20261112T120000Z", "Reading", course=8),
    )
    checked = client.post("/api/canvas/sync", json={"review_new": True}).json["review"]
    (course,) = checked["courses"]
    assert [item["uid"] for item in course["assignments"]] == ["event-assignment-3"]
    assert len(client.get("/api/tasks").json) == 2
    assert len(client.get("/api/canvas/history").json) == 1
    result = client.post("/api/canvas/sync", json={"snapshot": checked["snapshot"]})
    assert (result.json["added"], result.json["unmapped"]) == (1, 1)
    task = next(task for task in client.get("/api/tasks").json if task["name"] == "Final exam")
    assert (task["type"], task["workload"], task["priority"]) == ("Exam", "Heavy", "High")
    assert client.post("/api/canvas/sync", json={"review_new": True}).json["unchanged"] == 1


def test_inbox_changes_unmapped_courses_and_review(client, feed):
    confirm(client, {"7": "new"})
    first = client.get("/api/canvas/inbox").json
    assert first["unread"] == 2
    assert all(item["task_id"] and item["kind"] == "added" for item in first["items"])
    newest = first["items"][0]["id"]
    feed["content"] = calendar(
        assignment(1, ":20261106T120000Z", "Quiz"),
        assignment(2, ";VALUE=DATE:20261110", "Reading"),
        assignment(3, ";VALUE=DATE:20261110", "New course reading", course=8, label="History"),
    )
    for _ in range(2):
        assert client.post("/api/canvas/sync", json={}).status_code == 200
    assert client.post("/api/canvas/inbox/review-all", json={"through_id": newest}).status_code == 204
    items = client.get("/api/canvas/inbox").json["items"]
    moved, unmapped = items
    assert moved["kind"] == "deadline"
    assert moved["previous_deadline"]["date"] == "2026-11-07"
    assert moved["deadline"]["date"] == "2026-11-06"
    assert unmapped["kind"] == "unmapped" and unmapped["course"] == "History"
    assert client.patch(f"/api/canvas/inbox/{moved['id']}").status_code == 204
    assert client.get("/api/canvas/inbox").json["unread"] == 1
    course_id = client.get("/api/courses").json[0]["id"]
    confirm(client, {"7": course_id, "8": "new"})
    (added,) = client.get("/api/canvas/inbox").json["items"]
    assert added["kind"] == "added" and added["course"] == "History"
