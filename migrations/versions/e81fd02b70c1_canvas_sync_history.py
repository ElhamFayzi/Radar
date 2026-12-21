"""Add recent Canvas sync history."""

import sqlalchemy as sa
from alembic import op


revision = "e81fd02b70c1"
down_revision = "b3acd7a8940e"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "canvas_sync_runs",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("finished_at", sa.String(), nullable=False),
        sa.Column("trigger", sa.String(), nullable=False),
        sa.Column("totals", sa.JSON()),
        sa.Column("changes", sa.JSON(), nullable=False),
        sa.Column("error", sa.Text()),
    )


def downgrade():
    op.drop_table("canvas_sync_runs")
