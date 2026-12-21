from datetime import datetime, timezone

from playwright.sync_api import expect

from tests.test_canvas import assignment, calendar, confirm


def test_assumed_deadlines_are_labeled_across_task_views(page, base_url, flask_app, monkeypatch):
    feed = calendar(
        assignment(1, ";VALUE=DATE:20261109", "Date-only reading"),
        assignment(2, ":20261110T045900Z", "Timed reading"),
    )
    monkeypatch.setattr("app.routes.canvas.fetch_feed", lambda url: feed)
    confirm(flask_app.test_client(), {"7": "new"})
    course_id = page.request.get(f"{base_url}/api/courses").json()[0]["id"]
    assert page.request.post(f"{base_url}/api/tasks", data={
        "course_id": course_id, "name": "Manual reading", "due_date": "2026-11-09", "due_time": "23:59",
    }).ok
    page.clock.set_fixed_time(datetime(2026, 11, 7, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    nav = page.locator("#nav")
    digest = page.get_by_role("region", name="Coming up")
    expect(digest.get_by_role("listitem").filter(has_text="Date-only reading").locator(".due-assumed")).to_be_visible()

    for view, selector in [
        ("Dashboard", ".urgent-row"),
        ("Table", "tbody tr"),
        ("Kanban", ".kcard"),
        ("Timeline", ".tl-block"),
    ]:
        nav.get_by_role("button", name=view).click()
        rows = page.locator(selector)
        expect(rows.filter(has_text="Date-only reading").locator(".due-assumed")).to_have_text("Assumed time")
        for title in ["Timed reading", "Manual reading"]:
            row = rows.filter(has_text=title)
            expect(row).to_have_count(1)
            expect(row.locator(".due-assumed")).to_have_count(0)

    expect(page.locator(".lane-block").filter(has_text="Date-only reading")).to_have_attribute(
        "title", "Date-only reading — due Mon Nov 9 11:59pm (assumed time) · Watch",
    )
    page.get_by_text("Plan", exact=True).click()
    due = page.locator(".plan-deadline").filter(has_text="Date-only reading")
    expect(due.locator(".due-assumed")).to_be_visible()
    expect(page.get_by_role("complementary", name="Unplanned").locator(".due-assumed")).to_have_count(1)
    due.click()
    expect(page.locator("#due-time-assumption")).to_contain_text("Canvas provided a date only.")
    page.get_by_role("button", name="Cancel", exact=True).click()

    task_id = next(task["id"] for task in page.request.get(f"{base_url}/api/tasks").json()
                   if task["name"] == "Date-only reading")
    assert page.request.patch(f"{base_url}/api/tasks/{task_id}", data={"status": "Done"}).ok
    page.reload()
    page.get_by_role("button", name="Archive").click()
    expect(page.locator(".archive-row").filter(has_text="Date-only reading").locator(".due-assumed")).to_be_visible()


def test_review_and_edit_assumed_deadline_from_badge(page, base_url, flask_app, monkeypatch):
    feed = calendar(
        assignment(1, ";VALUE=DATE:20261109", "Confirm reading"),
        assignment(2, ";VALUE=DATE:20261110", "Reschedule reading"),
        assignment(3, ";VALUE=DATE:20261111", "Unconfirmed reading"),
    )
    monkeypatch.setattr("app.routes.canvas.fetch_feed", lambda url: feed)
    confirm(flask_app.test_client(), {"7": "new"})
    page.clock.set_fixed_time(datetime(2026, 11, 7, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    page.locator("#nav").get_by_role("button", name="Table").click()
    confirmed = page.get_by_role("row").filter(has_text="Confirm reading")
    edited = page.get_by_role("row").filter(has_text="Reschedule reading")
    unconfirmed = page.get_by_role("row").filter(has_text="Unconfirmed reading")

    confirmed.get_by_role("button", name="Assumed time").click()
    expect(page.get_by_label("Due time", exact=True)).to_be_focused()
    expect(page.get_by_label("Due time", exact=True)).to_have_value("23:59")
    page.get_by_label("Confirm this due time").check()
    page.get_by_role("button", name="Save changes").click()
    expect(confirmed.locator(".due-assumed")).to_have_count(0)

    edited.get_by_role("button", name="Assumed time").click()
    page.get_by_label("Due time", exact=True).fill("18:30")
    page.get_by_role("button", name="Save changes").click()
    expect(edited).to_contain_text("6:30pm")
    expect(edited.locator(".due-assumed")).to_have_count(0)
    edited.get_by_role("button", name="Edit", exact=True).click()
    expect(page.get_by_text("Due time set by you.")).to_be_visible()
    page.get_by_role("button", name="Cancel", exact=True).click()

    unconfirmed.get_by_role("button", name="Assumed time").click()
    page.get_by_role("button", name="Save changes").click()
    expect(page.get_by_text("Edit task", exact=True)).to_have_count(0)
    expect(unconfirmed.locator(".due-assumed")).to_be_visible()
