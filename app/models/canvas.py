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

    __mapper_args__ = {"version_id_col": revision}
