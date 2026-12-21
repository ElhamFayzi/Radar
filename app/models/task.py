import enum
from datetime import date, datetime, time, timezone
from typing import List, Optional

from app.extensions import db
from app.models.work_block import WorkBlock


class TaskType(str, enum.Enum):
    HOMEWORK = "Homework"
    EXAM = "Exam"
    PROJECT = "Project"
    READING = "Reading"
    PAPER = "Paper"
    OTHER = "Other"


class Priority(str, enum.Enum):
    LOW = "Low"
    MEDIUM = "Medium"
    HIGH = "High"


class Workload(str, enum.Enum):
    LIGHT = "Light"
    MODERATE = "Moderate"
    HEAVY = "Heavy"


class TaskStatus(str, enum.Enum):
    NOT_STARTED = "Not Started"
    IN_PROGRESS = "In Progress"
    DONE = "Done"


class ReminderLeadTime(str, enum.Enum):
    NONE = "No reminder"
    DAY_OF = "Day of"
    ONE_DAY_BEFORE = "1 day before"
    TWO_DAYS_BEFORE = "2 days before"
    ONE_WEEK_BEFORE = "1 week before"


class Task(db.Model):
    __tablename__ = "tasks"
    __table_args__ = (db.UniqueConstraint("canvas_host", "canvas_uid", name="uq_task_canvas_identity"),)

    id: db.Mapped[int] = db.mapped_column(primary_key=True)
    course_id: db.Mapped[int] = db.mapped_column(db.ForeignKey("courses.id"), nullable=False)
    name: db.Mapped[str] = db.mapped_column(db.String(200), nullable=False)
    type: db.Mapped[TaskType] = db.mapped_column(
        db.Enum(TaskType), default=TaskType.HOMEWORK, nullable=False
    )
    due_date: db.Mapped[date] = db.mapped_column(nullable=False)
    due_time: db.Mapped[time] = db.mapped_column(default=lambda: time(23, 59), nullable=False)
    priority: db.Mapped[Priority] = db.mapped_column(
        db.Enum(Priority), default=Priority.MEDIUM, nullable=False
    )
    workload: db.Mapped[Workload] = db.mapped_column(
        db.Enum(Workload), default=Workload.MODERATE, nullable=False
    )
    weight: db.Mapped[Optional[float]] = db.mapped_column(default=None)
    status: db.Mapped[TaskStatus] = db.mapped_column(
        db.Enum(TaskStatus), default=TaskStatus.NOT_STARTED, nullable=False
    )
    notes: db.Mapped[Optional[str]] = db.mapped_column(db.Text)
    recurring: db.Mapped[bool] = db.mapped_column(default=False, nullable=False)
    series_id: db.Mapped[Optional[str]] = db.mapped_column(db.String(32), default=None)
    reminder: db.Mapped[ReminderLeadTime] = db.mapped_column(
        db.Enum(ReminderLeadTime), default=ReminderLeadTime.TWO_DAYS_BEFORE, nullable=False
    )
    created_at: db.Mapped[datetime] = db.mapped_column(
        default=lambda: datetime.now(timezone.utc)
    )
    completed_at: db.Mapped[Optional[datetime]] = db.mapped_column(default=None)
    canvas_host: db.Mapped[Optional[str]]
    canvas_uid: db.Mapped[Optional[str]]
    canvas_url: db.Mapped[Optional[str]]
    canvas_description: db.Mapped[Optional[str]] = db.mapped_column(db.Text)
    canvas_due_at_utc: db.Mapped[Optional[str]]
    canvas_time_confirmed: db.Mapped[bool] = db.mapped_column(
        nullable=False, default=False, server_default=db.false()
    )

    course: db.Mapped["Course"] = db.relationship(back_populates="tasks")
    subtasks: db.Mapped[List["Subtask"]] = db.relationship(
        back_populates="task", cascade="all, delete-orphan", order_by="Subtask.id"
    )
    work_blocks: db.Mapped[list[WorkBlock]] = db.relationship(
        cascade="all, delete-orphan", lazy="selectin"
    )

    def to_dict(self) -> dict:
        blocks = sorted(self.work_blocks, key=lambda block: (block.work_date, block.id))
        first = blocks[0] if blocks else None
        result = {
            "id": self.id,
            "course": self.course.to_dict(),
            "name": self.name,
            "type": self.type.value,
            "due_date": self.due_date.isoformat(),
            "due_time": self.due_time.strftime("%H:%M"),
            "work_date": first.work_date.isoformat() if first else None,
            "work_minutes": first.work_minutes if first else None,
            "work_blocks": [block.to_dict() for block in blocks],
            "priority": self.priority.value,
            "workload": self.workload.value,
            "weight": self.weight,
            "status": self.status.value,
            "notes": self.notes,
            "recurring": self.recurring,
            "reminder": self.reminder.value,
            "completed_at": self.completed_at.isoformat() if self.completed_at else None,
            "subtasks": [subtask.to_dict() for subtask in self.subtasks],
        }
        if self.canvas_uid is not None:
            date_only = self.canvas_due_at_utc is None
            result["canvas"] = {
                "url": self.canvas_url,
                "description": self.canvas_description,
                "date_only": date_only,
                "assumed_time": date_only and not self.canvas_time_confirmed,
            }
        return result

    def __repr__(self) -> str:
        return f"<Task {self.name}>"
