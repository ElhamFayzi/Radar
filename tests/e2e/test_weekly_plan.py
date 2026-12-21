from datetime import datetime, timezone

from playwright.sync_api import expect


def test_schedule_and_clear_work_without_moving_deadline(page, base_url, course):
    response = page.request.post(f"{base_url}/api/tasks", data={
        "course_id": course["id"], "name": "Research paper",
        "due_date": "2026-12-25", "due_time": "17:00",
    })
    assert response.ok
    page.clock.set_fixed_time(datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    page.locator("#nav").get_by_role("button", name="Timeline").click()
    page.get_by_text("Plan", exact=True).click()
    page.get_by_role("button", name="Plan work for Research paper").click()
    page.get_by_label("Work date").fill("2026-12-22")
    page.get_by_label("Planned minutes").fill("90")
    page.get_by_role("button", name="Save changes").click()
    tuesday = page.get_by_role("region", name="Tue Dec 22")
    friday = page.get_by_role("region", name="Fri Dec 25")
    expect(tuesday.get_by_text("1h 30m planned")).to_be_visible()
    expect(friday.get_by_role("button", name="Due 5:00pm · Research paper")).to_be_visible()

    page.reload()
    page.locator("#nav").get_by_role("button", name="Timeline").click()
    page.get_by_text("Plan", exact=True).click()
    tuesday.get_by_role("button", name="Research paper 1h 30m").click()
    page.get_by_role("button", name="Clear work plan").click()
    page.get_by_role("button", name="Save changes").click()
    expect(page.get_by_role("button", name="Plan work for Research paper")).to_be_visible()
