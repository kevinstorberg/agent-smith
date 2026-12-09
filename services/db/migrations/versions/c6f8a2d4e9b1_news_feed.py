"""Create the continuous news feed."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "c6f8a2d4e9b1"
down_revision = "b5e7a9c2d4f6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "news_feed_updates",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("author", sa.Text(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False, server_default="progress"),
        sa.Column("project", sa.Text(), nullable=False, server_default=""),
        sa.Column("handoff_to", sa.Text(), nullable=False, server_default=""),
        sa.Column("request_id", postgresql.UUID(), nullable=False, unique=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("statement_timestamp()"),
        ),
        sa.CheckConstraint(
            "length(btrim(author)) BETWEEN 1 AND 64", name="ck_news_feed_author"
        ),
        sa.CheckConstraint(
            "length(btrim(body)) BETWEEN 1 AND 8000", name="ck_news_feed_body"
        ),
        sa.CheckConstraint(
            "kind IN ('progress', 'discovery', 'claim', 'handoff', 'completed')",
            name="ck_news_feed_kind",
        ),
        sa.CheckConstraint("length(project) <= 200", name="ck_news_feed_project"),
        sa.CheckConstraint(
            "length(handoff_to) <= 200 AND ((kind = 'handoff' AND length(btrim(handoff_to)) > 0) OR (kind <> 'handoff' AND handoff_to = ''))",
            name="ck_news_feed_handoff",
        ),
    )


def downgrade() -> None:
    op.drop_table("news_feed_updates")
