"""Add the opt-in preference for automatic Canvas refresh."""

import sqlalchemy as sa
from alembic import op


revision = "b3acd7a8940e"
down_revision = "7b8c1b508a31"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("canvas_connection", sa.Column(
        "auto_sync", sa.Boolean(), nullable=False, server_default=sa.false(),
    ))


def downgrade():
    with op.batch_alter_table("canvas_connection") as batch:
        batch.drop_column("auto_sync")
