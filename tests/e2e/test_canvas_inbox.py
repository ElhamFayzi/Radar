from playwright.sync_api import expect

from tests.test_canvas import assignment, calendar, confirm


def test_canvas_inbox_opens_tasks_and_keeps_review_state(page, base_url, flask_app, monkeypatch):
    feed = calendar(assignment(1, ";VALUE=DATE:20261109", "Reading"))
    monkeypatch.setattr("app.routes.canvas.fetch_feed", lambda url: feed)
    confirm(flask_app.test_client(), {"7": "new"})
    feed = calendar(
        assignment(1, ";VALUE=DATE:20261108", "Reading"),
        assignment(2, ";VALUE=DATE:20261110", "History notes", course=8, label="History"),
    )
    assert flask_app.test_client().post("/api/canvas/sync", json={}).status_code == 200

    page.goto(base_url)
    page.get_by_role("button", name="What changed? · 3 unread").click()
    inbox = page.get_by_role("region", name="Canvas change inbox")
    moved = inbox.locator(".canvas-inbox-item").filter(has_text="Deadline moved earlier")
    expect(moved).to_contain_text("2026-11-09 23:59 Assumed time → 2026-11-08 23:59 Assumed time")
    moved.get_by_role("button", name="Open task").click()
    expect(page.get_by_text("Edit task", exact=True)).to_be_visible()
    page.get_by_role("button", name="Cancel", exact=True).click()
    moved.get_by_role("button", name="Mark reviewed").click()
    expect(page.get_by_role("button", name="What changed? · 2 unread")).to_be_visible()

    page.reload()
    page.get_by_role("button", name="What changed? · 2 unread").click()
    expect(inbox.get_by_text("Deadline moved earlier", exact=False)).to_have_count(0)
    inbox.get_by_role("button", name="Map course").click()
    expect(page.get_by_role("group", name="History", exact=True)).to_be_visible()
    page.get_by_role("button", name="Dashboard").click()
    inbox.get_by_role("button", name="Mark all reviewed").click()
    expect(inbox.get_by_text("You’re caught up on Canvas changes.")).to_be_visible()
