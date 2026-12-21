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
    page.get_by_role("button", name="Remove work block").click()
    page.get_by_role("button", name="Save changes").click()
    expect(page.get_by_role("button", name="Plan work for Research paper")).to_be_visible()


def test_dashboard_todays_plan_links_to_weekly_board(page, base_url, course):
    for name, day, minutes in [("Reading", "2026-12-21", 45), ("Essay", "2026-12-21", 90),
                               ("Tomorrow’s work", "2026-12-22", 30)]:
        assert page.request.post(f"{base_url}/api/tasks", data={
            "course_id": course["id"], "name": name, "due_date": "2026-12-25",
            "work_date": day, "work_minutes": minutes,
        }).ok
    page.clock.set_fixed_time(datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    plan = page.get_by_role("region", name="Today’s plan")
    expect(plan.get_by_text("2h 15m planned")).to_be_visible()
    expect(plan.get_by_role("button", name="Reading", exact=False)).to_contain_text("45m")
    expect(plan.get_by_text("Tomorrow’s work")).to_have_count(0)
    plan.get_by_role("button", name="Open weekly plan").click()
    expect(page.get_by_role("region", name="Mon Dec 21").get_by_text("2h 15m planned")).to_be_visible()


def test_plan_scrolls_in_both_directions_and_keeps_position(page, base_url, course):
    for name, day in [("Past reading", "2026-11-15"), ("Future paper", "2027-02-01")]:
        assert page.request.post(f"{base_url}/api/tasks", data={
            "course_id": course["id"], "name": name, "due_date": day,
            "work_date": day, "work_minutes": 45,
        }).ok
    page.clock.set_fixed_time(datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    page.get_by_role("button", name="Open weekly plan").click()
    days = page.get_by_role("region", name="Scrollable planning days")
    expect(days.get_by_role("region", name="Mon Dec 21")).to_be_in_viewport()

    days.evaluate("element => { element.scrollLeft = 0; }")
    past = days.get_by_role("button", name="Past reading 45m")
    expect(past).to_be_attached()
    past.scroll_into_view_if_needed()
    expect(past).to_be_in_viewport()

    page.get_by_role("button", name="Today", exact=True).click()
    for _ in range(2):
        size = days.evaluate("element => element.childElementCount")
        days.evaluate("element => { element.scrollLeft = element.scrollWidth; }")
        expect(days.locator(".plan-day")).to_have_count(size + 28)
    future = days.get_by_role("button", name="Future paper 45m")
    future.scroll_into_view_if_needed()
    future.click()
    page.get_by_label("Planned minutes").fill("75")
    page.get_by_role("button", name="Save changes").click()
    expect(days.get_by_role("button", name="Future paper 1h 15m")).to_be_in_viewport()
    page.get_by_role("button", name="Today", exact=True).click()
    expect(days.get_by_role("region", name="Mon Dec 21")).to_be_in_viewport()


def test_drag_unplanned_task_to_day_and_move_work_block(page, base_url, course):
    response = page.request.post(f"{base_url}/api/tasks", data={
        "course_id": course["id"], "name": "Research paper", "workload": "Light",
        "due_date": "2026-12-25", "due_time": "17:00",
    })
    assert response.ok
    task_id = response.json()["id"]
    page.clock.set_fixed_time(datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    page.get_by_role("button", name="Open weekly plan").click()
    tuesday = page.get_by_role("region", name="Tue Dec 22")
    wednesday = page.get_by_role("region", name="Wed Dec 23")
    unplanned = page.get_by_role("complementary", name="Unplanned")
    unplanned.get_by_role("listitem").filter(has_text="Research paper").drag_to(tuesday)
    block = tuesday.get_by_role("button", name="Research paper 1h 30m")
    expect(block).to_be_visible()
    expect(tuesday.get_by_text("1h 30m planned")).to_be_visible()
    expect(unplanned.get_by_text("No unplanned tasks.")).to_be_visible()

    block.click()
    page.get_by_label("Planned minutes").fill("75")
    page.get_by_role("button", name="Save changes").click()
    tuesday.get_by_role("button", name="Research paper 1h 15m").drag_to(wednesday)
    expect(wednesday.get_by_role("button", name="Research paper 1h 15m")).to_be_visible()
    expect(tuesday.get_by_text("0m planned")).to_be_visible()
    saved = page.request.get(f"{base_url}/api/tasks/{task_id}").json()
    assert (saved["work_date"], saved["work_minutes"]) == ("2026-12-23", 75)
    assert (saved["due_date"], saved["due_time"]) == ("2026-12-25", "17:00")

    days = page.get_by_role("region", name="Scrollable planning days")
    source = wednesday.get_by_role("button", name="Research paper 1h 15m")
    source.hover()
    viewport = days.bounding_box()
    start_scroll = days.evaluate("element => element.scrollLeft")
    edge_x, edge_y = viewport["x"] + viewport["width"] - 10, viewport["y"] + 20
    page.mouse.down()
    page.mouse.move(edge_x, edge_y, steps=15)
    page.mouse.move(edge_x - 1, edge_y)
    page.wait_for_function(
        "start => document.querySelector('.plan-days').scrollLeft > start + 158",
        arg=start_scroll,
    )
    page.keyboard.press("Escape")
    page.mouse.up()
    expect(page.locator(".plan-drop-target, .plan-dragging")).to_have_count(0)
    assert page.request.get(f"{base_url}/api/tasks/{task_id}").json() == saved

    page.get_by_role("button", name="Today", exact=True).click()
    wednesday.get_by_role("button", name="Research paper 1h 15m").drag_to(unplanned)
    expect(unplanned.get_by_role("button", name="Plan work for Research paper")).to_be_visible()
    expect(wednesday.get_by_text("0m planned")).to_be_visible()
    saved = page.request.get(f"{base_url}/api/tasks/{task_id}").json()
    assert (saved["work_date"], saved["work_minutes"]) == (None, None)
    assert (saved["due_date"], saved["due_time"]) == ("2026-12-25", "17:00")


def test_multiple_blocks_can_be_scheduled_and_moved_independently(page, base_url, course):
    response = page.request.post(f"{base_url}/api/tasks", data={
        "course_id": course["id"], "name": "Research paper", "due_date": "2026-12-25",
        "work_date": "2026-12-21", "work_minutes": 45,
    })
    assert response.ok
    task_url = f"{base_url}/api/tasks/{response.json()['id']}"
    first_id = response.json()["work_blocks"][0]["id"]
    page.clock.set_fixed_time(datetime(2026, 12, 21, 12, tzinfo=timezone.utc))
    page.goto(base_url)
    today = page.get_by_role("region", name="Today’s plan")
    today.get_by_role("button", name="Research paper", exact=False).click()
    page.get_by_role("button", name="Add work block").click()
    second = page.get_by_role("group", name="Work block 2")
    second.get_by_label("Work date").fill("2026-12-22")
    second.get_by_label("Planned minutes").fill("90")
    page.get_by_role("button", name="Save changes").click()
    expect(today.get_by_text("45m planned")).to_be_visible()
    page.get_by_role("button", name="Open weekly plan").click()

    monday = page.get_by_role("region", name="Mon Dec 21")
    tuesday = page.get_by_role("region", name="Tue Dec 22")
    block = tuesday.get_by_role("button", name="Research paper 1h 30m")
    expect(block).to_be_visible()
    block.drag_to(monday)
    expect(monday.get_by_text("2h 15m planned")).to_be_visible()
    expect(tuesday.get_by_text("0m planned")).to_be_visible()

    saved = page.request.get(task_url).json()["work_blocks"]
    assert [(item["work_date"], item["work_minutes"]) for item in saved] == [
        ("2026-12-21", 45), ("2026-12-21", 90),
    ]
    assert saved[0]["id"] == first_id
    page.reload()
    expect(today.get_by_text("2h 15m planned")).to_be_visible()
    page.get_by_role("button", name="Open weekly plan").click()
    unplanned = page.get_by_role("complementary", name="Unplanned")
    monday.get_by_role("button", name="Research paper 1h 30m").drag_to(unplanned)
    expect(monday.get_by_text("45m planned")).to_be_visible()
    expect(unplanned.get_by_text("No unplanned tasks.")).to_be_visible()
    updated = page.request.get(task_url).json()
    assert updated["work_blocks"] == [saved[0]]
    assert updated["due_date"] == "2026-12-25"
