"""Download and normalize the assignment entries in a Canvas calendar."""

import re
from dataclasses import dataclass
from datetime import date, datetime, time, timezone
from http.client import HTTPException
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, build_opener
from zoneinfo import ZoneInfo


MAX_FEED_BYTES = 5 * 1024 * 1024


@dataclass(frozen=True)
class Assignment:
    uid: str
    course_id: str
    course_label: str
    title: str
    due_date: date
    due_time: time
    due_at_utc: str | None
    description: str
    url: str


class FeedError(ValueError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def feed_hostname(url: str) -> str:
    if any(char.isspace() or ord(char) < 32 for char in url):
        raise FeedError("Paste an HTTPS Canvas calendar link from your Instructure school.")
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        if (
            parts.scheme == "https" and parts.netloc.lower() == host
            and re.fullmatch(r"[a-z0-9][a-z0-9-]*\.instructure\.com", host)
            and re.fullmatch(r"/feeds/[^?#\s]+\.ics", parts.path)
            and not parts.fragment
        ):
            return host
    except ValueError:
        pass
    raise FeedError("Paste an HTTPS Canvas calendar link from your Instructure school.")


def fetch_feed(url: str) -> str:
    feed_hostname(url)
    opener = build_opener(ProxyHandler({}), HTTPSHandler(), NoRedirect())
    try:
        with opener.open(url, timeout=10) as response:
            data = response.read(MAX_FEED_BYTES + 1)
        if len(data) > MAX_FEED_BYTES:
            raise FeedError("The Canvas calendar exceeds 5 MB.")
        return data.decode("utf-8-sig")
    except (URLError, OSError, HTTPException, UnicodeError):
        raise FeedError("Could not read the calendar from Canvas. Check your feed link and try again.") from None


def _text(value):
    return re.sub(r"\\([nN,;\\])", lambda m: "\n" if m[1] in "nN" else m[1], value)


def _assignment(fields, host, zone):
    uid = fields["UID"][1]
    url = fields["URL"][1]
    parts = urlsplit(url)
    context = parse_qs(parts.query).get("include_contexts", [""])[0]
    match = re.fullmatch(r"course_(\d+)", context)
    if parts.scheme != "https" or parts.netloc.lower() != host or not match:
        raise ValueError("Invalid assignment URL")
    params, start = fields["DTSTART"]
    exact = None
    if "VALUE=DATE" in params:
        due_date = datetime.strptime(start, "%Y%m%d").date()
        due_time = time(23, 59)
    else:
        instant = datetime.strptime(start, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        exact = instant.isoformat()
        local = instant.astimezone(zone)
        due_date, due_time = local.date(), local.time()

    summary = _text(fields["SUMMARY"][1]).strip()
    title, separator, label = summary.rpartition(" [")
    if not separator or not label.endswith("]") or not title.strip():
        title, label = summary, ""
    if not title:
        raise ValueError("Empty assignment title")
    return Assignment(
        uid, match[1], label[:-1].strip() or f"Canvas course {match[1]}",
        title.strip(), due_date, due_time, exact, _text(fields.get("DESCRIPTION", ([], ""))[1]), url,
    )


def parse_feed(content: str, host: str, zone: ZoneInfo) -> list[Assignment]:
    lines = re.sub(r"\r?\n[ \t]", "", content.lstrip("\ufeff")).strip().split("\n")
    lines = [line.rstrip("\r") for line in lines]
    if len(lines) < 3 or lines[0] != "BEGIN:VCALENDAR" or lines[-1] != "END:VCALENDAR":
        raise FeedError("Canvas did not return a complete calendar.")

    assignments = {}
    fields = None
    depth = 0
    for line in lines[1:-1]:
        if line == "BEGIN:VEVENT" and fields is None:
            fields, depth = {}, 0
        elif fields is None:
            continue
        elif line == "END:VEVENT" and depth == 0:
            if re.fullmatch(r"event-assignment-\d+", fields.get("UID", ([], ""))[1]):
                try:
                    item = _assignment(fields, host, zone)
                except (KeyError, ValueError):
                    raise FeedError("A Canvas assignment has an unsupported date or invalid details.") from None
                if item.uid in assignments and assignments[item.uid] != item:
                    raise FeedError("The Canvas calendar has conflicting entries for the same assignment.")
                assignments[item.uid] = item
            fields = None
        elif line.startswith("BEGIN:"):
            depth += 1
        elif line.startswith("END:"):
            depth -= 1
        elif depth == 0:
            key, separator, value = line.partition(":")
            name, *params = key.upper().split(";")
            if separator and name in {"UID", "URL", "SUMMARY", "DESCRIPTION", "DTSTART"}:
                fields[name] = (params, value)
    if fields is not None:
        raise FeedError("Canvas returned an incomplete event.")
    return sorted(assignments.values(), key=lambda item: (item.due_date, item.due_time, item.uid))
