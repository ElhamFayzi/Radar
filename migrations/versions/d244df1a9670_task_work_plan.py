"""Add a work date and duration to tasks."""

import sqlalchemy as sa
from alembic import op

revision = "d244df1a9670"
down_revision = "c601e027ee14"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("tasks", sa.Column("work_date", sa.Date()))
    op.add_column("tasks", sa.Column("work_minutes", sa.Integer()))


def downgrade():
    with op.batch_alter_table("tasks") as batch:
        batch.drop_column("work_minutes")
        batch.drop_column("work_date")
