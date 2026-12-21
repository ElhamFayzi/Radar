"""Move single-task plans into independently editable work blocks."""

import sqlalchemy as sa
from alembic import op


revision = "5991e268da91"
down_revision = "364f8db97c02"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "work_blocks",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("task_id", sa.Integer(), sa.ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False),
        sa.Column("work_date", sa.Date(), nullable=False),
        sa.Column("work_minutes", sa.Integer(), nullable=False),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_work_blocks_task_id", "work_blocks", ["task_id"])
    op.execute("""
        INSERT INTO work_blocks (task_id, work_date, work_minutes)
        SELECT id, work_date, work_minutes FROM tasks
        WHERE work_date IS NOT NULL AND work_minutes IS NOT NULL
    """)
    # SQLite supports dropping these unconstrained columns in place. This
    # preserves the parent rows referenced by work blocks and subtasks.
    op.drop_column("tasks", "work_minutes")
    op.drop_column("tasks", "work_date")


def downgrade():
    op.add_column("tasks", sa.Column("work_date", sa.Date()))
    op.add_column("tasks", sa.Column("work_minutes", sa.Integer()))
    op.execute("""
        UPDATE tasks SET (work_date, work_minutes) = (
            SELECT work_date, work_minutes FROM work_blocks
            WHERE task_id = tasks.id ORDER BY work_date, id LIMIT 1
        )
    """)
    op.drop_table("work_blocks")
