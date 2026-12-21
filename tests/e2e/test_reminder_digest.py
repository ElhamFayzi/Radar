from datetime import datetime, timezone

from playwright.sync_api import expect


def test_digest_respects_lead_times_and_can_plan_work(page, base_url, course):
    for name, day, time, reminder, status in [
        ("Evening quiz", "2026-12-21", "19:00", "Day of", "Not Started"),
        ("Morning quiz", "2026-12-21", "16:00", "Day of", "Not Started"),
        ("Reading", "2026-12-22", "17:00", "1 day before", "In Progress"),
        ("Problem set", "2026-12-23", "17:00", "2 days before", "Not Started"),
        ("Final paper", "2026-12-28", "17:00", "1 week before", "Not Started"),
        ("Too early", "2026-12-24", "17:00", "2 days before", "Not Started"),
        ("No alert", "2026-12-21", "17:00", "No reminder", "Not Started"),
        ("Finished", "2026-12-21", "17:00", "Day of", "Done"),
        ("Previous day", "2026-12-20", "17:00", "Day of", "Not Started"),
    ]:
        assert page.request.post(f"{base_url}/api/tasks", data={
            "course_id": course["id"], "name": name, "due_date": day, "due_time": time,
            "reminder": reminder, "status": status,
        }).ok

    page.clock.set_fixed_time(datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    digest = page.get_by_role("region", name="Coming up")
    expect(digest.locator("li strong")).to_have_text([
        "Morning quiz", "Evening quiz", "Reading", "Problem set", "Final paper",
    ])
    reading = digest.get_by_role("listitem").filter(has_text="Reading")
    expect(reading).to_contain_text("CS 101 · Due Tue Dec 22 at 5:00pm")
    reading.get_by_role("button", name="Plan work").click()
    expect(page.get_by_label("Work date")).to_have_value("2026-12-21")
    page.get_by_label("Planned minutes").fill("45")
    page.get_by_role("button", name="Save changes").click()
    expect(reading).to_contain_text("Planned Mon Dec 21")
    expect(reading.get_by_role("button", name="Edit plan")).to_be_visible()
    expect(page.get_by_role("region", name="Today’s plan")).to_contain_text("45m planned")
    reading.get_by_role("button", name="Open task").click()
    expect(page.get_by_text("Edit task", exact=True)).to_be_visible()


def test_digest_refreshes_at_midnight(page, base_url, course):
    assert page.request.post(f"{base_url}/api/tasks", data={
        "course_id": course["id"], "name": "Tomorrow’s quiz", "due_date": "2026-12-22",
        "reminder": "Day of",
    }).ok
    before_midnight = page.evaluate("new Date(2026, 11, 21, 23, 58).toISOString()")
    page.clock.install(time=before_midnight)
    page.goto(base_url)
    digest = page.get_by_role("region", name="Coming up")
    expect(digest.get_by_text("No upcoming reminders.")).to_be_visible()
    page.clock.fast_forward(121_000)
    expect(digest.get_by_text("Tomorrow’s quiz")).to_be_visible()
    expect(digest).to_contain_text("Due Tue Dec 22")
