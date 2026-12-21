"""Add Canvas subscription and assignment identity."""

import sqlalchemy as sa
from alembic import op


revision = "7b8c1b508a31"
down_revision = "17abf1792deb"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "canvas_connection",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("feed_url", sa.Text(), nullable=False),
        sa.Column("course_mappings", sa.JSON(), nullable=False),
        sa.Column("last_synced_at", sa.String(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
    )
    with op.batch_alter_table("tasks") as batch:
        batch.add_column(sa.Column("canvas_host", sa.String()))
        batch.add_column(sa.Column("canvas_uid", sa.String()))
        batch.add_column(sa.Column("canvas_url", sa.String()))
        batch.add_column(sa.Column("canvas_description", sa.Text()))
        batch.add_column(sa.Column("canvas_due_at_utc", sa.String()))
        batch.create_unique_constraint("uq_task_canvas_identity", ["canvas_host", "canvas_uid"])


def downgrade():
    with op.batch_alter_table("tasks") as batch:
        batch.drop_constraint("uq_task_canvas_identity", type_="unique")
        for column in ("canvas_host", "canvas_uid", "canvas_url", "canvas_description", "canvas_due_at_utc"):
            batch.drop_column(column)
    op.drop_table("canvas_connection")
