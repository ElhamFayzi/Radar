def test_quick_add_recognizes_course_name_without_spaces(page, base_url):
    course = page.request.post(
        f"{base_url}/api/courses",
        data={"name": "CSC251", "color": "#7aa2f7"},
    ).json()

    page.goto("/")
    quick_add = page.locator("#quick")
    quick_add.fill("CSC251 Final Exam due tomorrow")

    parsed = page.locator("#parse-bar")
    parsed_text = " ".join(parsed.inner_text().split())
    assert "Course CSC251" in parsed_text
    assert "Assignment Final Exam" in parsed_text

    with page.expect_response(
        lambda response: response.url.endswith("/api/tasks") and response.request.method == "GET"
    ):
        quick_add.press("Enter")

    tasks = page.request.get(f"{base_url}/api/tasks").json()
    assert len(tasks) == 1
    assert tasks[0]["course"]["id"] == course["id"]
    assert tasks[0]["name"] == "Final Exam"
