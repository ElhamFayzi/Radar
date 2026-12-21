from datetime import date

from app.extensions import db


class WorkBlock(db.Model):
    __tablename__ = "work_blocks"
    __table_args__ = {"sqlite_autoincrement": True}

    id: db.Mapped[int] = db.mapped_column(primary_key=True)
    task_id: db.Mapped[int] = db.mapped_column(
        db.ForeignKey("tasks.id", ondelete="CASCADE"), index=True
    )
    work_date: db.Mapped[date]
    work_minutes: db.Mapped[int]

    def to_dict(self):
        return {
            "id": self.id,
            "work_date": self.work_date.isoformat(),
            "work_minutes": self.work_minutes,
        }
