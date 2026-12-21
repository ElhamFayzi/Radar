from secrets import randbits

from app.extensions import db


class CanvasConnection(db.Model):
    """The local user's current Canvas subscription and course choices."""

    __tablename__ = "canvas_connection"

    id: db.Mapped[int] = db.mapped_column(primary_key=True)
    feed_url: db.Mapped[str] = db.mapped_column(db.Text, nullable=False)
    course_mappings: db.Mapped[dict] = db.mapped_column(db.JSON, nullable=False)
    last_synced_at: db.Mapped[str] = db.mapped_column(nullable=False)
    revision: db.Mapped[int] = db.mapped_column(nullable=False)
    auto_sync: db.Mapped[bool] = db.mapped_column(
        nullable=False, default=False, server_default=db.false()
    )

    # A replacement connection must have a different version even if the old
    # connection was deleted and a new one inserted during an in-flight sync.
    __mapper_args__ = {"version_id_col": revision, "version_id_generator": lambda _: randbits(62)}


class CanvasSyncRun(db.Model):
    __tablename__ = "canvas_sync_runs"

    id: db.Mapped[int] = db.mapped_column(primary_key=True)
    finished_at: db.Mapped[str] = db.mapped_column(nullable=False)
    trigger: db.Mapped[str] = db.mapped_column(nullable=False)
    totals: db.Mapped[dict | None] = db.mapped_column(db.JSON)
    changes: db.Mapped[list] = db.mapped_column(db.JSON, nullable=False)
    error: db.Mapped[str | None] = db.mapped_column(db.Text)

    def to_dict(self):
        return {
            "id": self.id, "finished_at": self.finished_at, "trigger": self.trigger,
            "totals": self.totals, "changes": self.changes, "error": self.error,
        }


class CanvasInboxItem(db.Model):
    __tablename__ = "canvas_inbox_items"
    __table_args__ = (
        db.UniqueConstraint("host", "course_id", name="uq_canvas_inbox_unmapped_course"),
        {"sqlite_autoincrement": True},
    )

    id: db.Mapped[int] = db.mapped_column(primary_key=True)
    host: db.Mapped[str]
    assignment_uid: db.Mapped[str | None]
    course_id: db.Mapped[str | None]
    change: db.Mapped[dict] = db.mapped_column(db.JSON)
    reviewed: db.Mapped[bool] = db.mapped_column(default=False, server_default=db.false(), index=True)
