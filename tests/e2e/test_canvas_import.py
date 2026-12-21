from datetime import datetime, timezone

from playwright.sync_api import expect

from app.models.canvas import CanvasConnection
from app.extensions import db
from tests.test_canvas import FEED_URL, assignment, calendar
from tests.test_canvas import confirm


def test_import_and_refresh_from_settings(page, base_url, flask_app, monkeypatch):
    content = calendar(assignment(1, ";VALUE=DATE:20261109", "Reading"))
    monkeypatch.setattr("app.routes.canvas.fetch_feed", lambda url: content)
    try:
        page.clock.set_fixed_time(datetime(2026, 11, 7, 12, tzinfo=timezone.utc))
        page.goto(base_url)
        page.get_by_role("button", name="Settings").click()
        connection_status = page.locator(".canvas-connection-status")
        expect(connection_status).to_have_text("Disconnected")
        page.get_by_label("Canvas calendar feed link").fill(FEED_URL)
        page.get_by_role("button", name="Preview import").click()
        expect(page.locator(".due-assumed")).to_be_visible()
        classification = page.locator('[data-canvas-assignment="event-assignment-1"]')
        expect(classification.get_by_label("Type")).to_have_value("Reading")
        expect(classification.get_by_label("Workload")).to_have_value("Light")
        urgency = classification.locator("[data-canvas-urgency]")
        expect(urgency).to_have_text("Urgency 55/100 · Watch")
        classification.get_by_label("Priority").select_option("High")
        expect(urgency).to_have_text("Urgency 75/100 · Urgent")
        page.get_by_role("button", name="Confirm import").click()
        expect(page.get_by_role("status")).to_contain_text("1 added")
        expect(connection_status).to_have_text("Connected")

        content = calendar(
            assignment(1, ":20261110T120000Z", "Revised reading"),
            assignment(2, ":20261111T120000Z", "Quiz"),
        )
        page.reload()
        page.get_by_role("button", name="Settings").click()
        page.get_by_role("button", name="Sync now").click()
        defaults = page.locator("summary").filter(has_text="1 new assignment in your mapped courses")
        expect(defaults).to_be_visible()
        suggestion = page.get_by_text("Exam / Moderate / Medium")
        expect(suggestion).to_be_hidden()
        defaults.click()
        expect(suggestion).to_be_visible()
        page.get_by_role("button", name="Review and override").click()
        page.locator('[data-canvas-assignment="event-assignment-2"]').get_by_label("Workload").select_option("Heavy")
        page.get_by_role("button", name="Confirm sync").click()
        expect(page.get_by_role("status")).to_contain_text("1 added, 1 updated")
        tasks = page.request.get(f"{base_url}/api/tasks").json()
        assert {task["name"] for task in tasks} == {"Revised reading", "Quiz"}
        assert next(task for task in tasks if task["name"] == "Revised reading")["priority"] == "High"
        assert next(task for task in tasks if task["name"] == "Quiz")["workload"] == "Heavy"
        page.get_by_role("button", name="Sync history").click()
        page.get_by_text("Manual sync · 1 added, 1 updated", exact=False).click()
        change = page.get_by_text("Deadline moved from", exact=False)
        expect(change).to_contain_text("2026-11-09 23:59")
        expect(change.locator(".due-assumed")).to_have_count(1)

        page.once("dialog", lambda dialog: dialog.dismiss())
        page.get_by_role("button", name="Disconnect Canvas").click()
        expect(page.get_by_role("button", name="Sync now")).to_be_visible()
        page.once("dialog", lambda dialog: dialog.accept())
        page.get_by_role("button", name="Disconnect Canvas").click()
        expect(page.get_by_role("status")).to_contain_text("Canvas disconnected.")
        expect(connection_status).to_have_text("Disconnected")
        expect(page.get_by_role("button", name="Sync now")).to_have_count(0)
        expect(page.get_by_text("Manual sync · 1 added, 1 updated", exact=False)).to_be_visible()
        assert page.request.get(f"{base_url}/api/tasks").json() == tasks
    finally:
        with flask_app.app_context():
            CanvasConnection.query.delete()
            db.session.commit()


def test_automatic_refresh_persists_and_runs_on_open_and_timer(page, base_url, flask_app, monkeypatch):
    content = calendar(assignment(1, ";VALUE=DATE:20261109", "Reading"))
    monkeypatch.setattr("app.routes.canvas.fetch_feed", lambda url: content)

    def update_feed(id, title):
        return calendar(assignment(1, ";VALUE=DATE:20261109", "Reading"),
                        assignment(id, ":20261111T120000Z", title))

    try:
        confirm(flask_app.test_client(), {"7": "new"})
        page.clock.install()
        page.goto(base_url)
        page.get_by_role("button", name="Settings").click()
        toggle = page.get_by_label("Automatically sync Canvas")
        expect(toggle).not_to_be_checked()
        with page.expect_response(lambda response: response.url.endswith("/api/canvas/sync")):
            toggle.check()
        expect(page.get_by_role("status")).to_contain_text("1 unchanged")
        expect(toggle).to_be_checked()

        content = update_feed(2, "Added by scheduled refresh")
        with page.expect_response(lambda response: response.url.endswith("/api/canvas/sync")) as scheduled:
            page.clock.fast_forward(30 * 60 * 1000 + 1000)
        assert scheduled.value.json()["added"] == 1
        expect(page.get_by_role("status")).to_contain_text("1 added")

        content = update_feed(3, "Added on launch")
        with page.expect_response(lambda response: response.url.endswith("/api/canvas/sync")) as startup:
            page.reload()
        assert startup.value.json()["added"] == 1
        page.get_by_role("button", name="Settings").click()
        expect(toggle).to_be_checked()
        expect(page.get_by_role("status")).to_contain_text("1 added")
        toggle.uncheck()
        expect(page.get_by_role("status")).to_have_text("Automatic Canvas sync is off.")
        assert page.request.get(f"{base_url}/api/canvas").json()["auto_sync"] is False
    finally:
        with flask_app.app_context():
            CanvasConnection.query.delete()
            db.session.commit()
