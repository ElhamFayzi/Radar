"""Track user-confirmed times for date-only Canvas assignments."""

import sqlalchemy as sa
from alembic import op


revision = "364f8db97c02"
down_revision = "d244df1a9670"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("tasks", sa.Column(
        "canvas_time_confirmed", sa.Boolean(), nullable=False, server_default=sa.false(),
    ))


def downgrade():
    with op.batch_alter_table("tasks") as batch:
        batch.drop_column("canvas_time_confirmed")
