"""Add the Canvas change inbox."""

import sqlalchemy as sa
from alembic import op


revision = "c601e027ee14"
down_revision = "e81fd02b70c1"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "canvas_inbox_items",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("host", sa.String(), nullable=False),
        sa.Column("assignment_uid", sa.String()),
        sa.Column("course_id", sa.String()),
        sa.Column("change", sa.JSON(), nullable=False),
        sa.Column("reviewed", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.UniqueConstraint("host", "course_id", name="uq_canvas_inbox_unmapped_course"),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_canvas_inbox_items_reviewed", "canvas_inbox_items", ["reviewed"])


def downgrade():
    op.drop_index("ix_canvas_inbox_items_reviewed", table_name="canvas_inbox_items")
    op.drop_table("canvas_inbox_items")
