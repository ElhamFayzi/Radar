from zoneinfo import ZoneInfo

from flask import Blueprint, current_app, jsonify, request
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm.exc import StaleDataError

from app.canvas_feed import FeedError, feed_hostname, fetch_feed, parse_feed
from app.canvas_sync import apply_sync, preview, snapshot_id
from app.extensions import db
from app.models.canvas import CanvasConnection


canvas_bp = Blueprint("canvas", __name__, url_prefix="/api/canvas")


def _status(connection):
    return {
        "connected": connection is not None,
        "auto_sync": connection.auto_sync if connection else False,
        "last_synced_at": connection.last_synced_at if connection else None,
        "timezone": current_app.config["CANVAS_TIMEZONE"],
    }


def _feed(data, connection):
    url = data.get("feed_url", connection.feed_url if connection else None)
    if not isinstance(url, str) or not url.strip() or len(url) > 4096:
        raise FeedError("Enter a Canvas calendar feed link.")
    url = url.strip()
    host = feed_hostname(url)
    return url, host, parse_feed(fetch_feed(url), host, ZoneInfo(current_app.config["CANVAS_TIMEZONE"]))


@canvas_bp.get("")
def canvas_status():
    return jsonify(_status(db.session.get(CanvasConnection, 1)))


@canvas_bp.patch("")
def canvas_settings():
    data = request.get_json()
    if not isinstance(data, dict) or type(data.get("auto_sync")) is not bool:
        return jsonify(error="Choose whether to enable automatic Canvas sync."), 400
    connection = db.session.get(CanvasConnection, 1)
    if connection is None:
        return jsonify(error="Connect a Canvas calendar first."), 400
    connection.auto_sync = data["auto_sync"]
    try:
        db.session.commit()
    except (OperationalError, StaleDataError):
        db.session.rollback()
        return jsonify(error="Canvas is syncing in another window. Please try again."), 409
    return jsonify(_status(connection))


@canvas_bp.post("/preview")
def canvas_preview():
    data = request.get_json()
    if not isinstance(data, dict):
        return jsonify(error="Invalid Canvas preview request."), 400
    connection = db.session.get(CanvasConnection, 1)
    try:
        url, host, assignments = _feed(data, connection)
        mappings = connection.course_mappings if connection and connection.feed_url == url else {}
        result = preview(host, assignments, mappings)
        return jsonify(**result, timezone=current_app.config["CANVAS_TIMEZONE"])
    except FeedError as error:
        return jsonify(error=str(error)), 400


@canvas_bp.post("/sync")
def canvas_sync():
    data = request.get_json()
    if not isinstance(data, dict):
        return jsonify(error="Invalid Canvas sync request."), 400
    mappings = data.get("mappings")
    links = data.get("links", {})
    automatic = data.get("automatic", False)
    if (
        (mappings is not None and not isinstance(mappings, dict))
        or not isinstance(links, dict)
        or type(automatic) is not bool
        or (automatic and mappings is not None)
        or (mappings is None and ("feed_url" in data or links))
    ):
        return jsonify(error="Invalid Canvas course or assignment selections."), 400
    connection = db.session.get(CanvasConnection, 1)
    if automatic and (connection is None or not connection.auto_sync):
        return jsonify(**_status(connection), paused=True)
    try:
        if connection is None and mappings is None:
            raise FeedError("Preview and confirm a Canvas feed first.")
        url, host, assignments = _feed(data, connection)
        if mappings is not None and data.get("snapshot") != snapshot_id(host, assignments):
            raise FeedError("The Canvas feed changed after your preview. Preview it again to review the changes.")
        connection, totals = apply_sync(connection, url, host, assignments, mappings, links)
        db.session.commit()
    except FeedError as error:
        db.session.rollback()
        return jsonify(error=str(error)), 400
    except (IntegrityError, OperationalError, StaleDataError):
        db.session.rollback()
        return jsonify(error="Could not save the Canvas sync. Please try again."), 409
    return jsonify(**_status(connection), **totals)
