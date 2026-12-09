"""Persist assistant conversations and bounded, replay-safe execution receipts."""

from alembic import op

revision = "d7a9b3e5f102"
down_revision = "c6f8a2d4e9b1"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE assistant_conversations (
            id UUID PRIMARY KEY,
            messages JSONB NOT NULL DEFAULT '[]',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE assistant_turns (
            id UUID PRIMARY KEY,
            conversation_id UUID NOT NULL REFERENCES assistant_conversations(id),
            body TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('running','completed','waiting_for_confirmation','failed','cancelled','interrupted')),
            device TEXT NOT NULL,
            stop_requested BOOLEAN NOT NULL DEFAULT false,
            error TEXT,
            lease_until TIMESTAMPTZ NOT NULL DEFAULT now() + interval '300 seconds',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX assistant_one_running_turn ON assistant_turns(conversation_id) WHERE status='running';
        CREATE TABLE assistant_actions (
            id UUID PRIMARY KEY,
            turn_id UUID NOT NULL REFERENCES assistant_turns(id),
            call_id TEXT NOT NULL,
            tool_key TEXT NOT NULL,
            server_key TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            name TEXT NOT NULL,
            arguments JSONB NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending','executing','completed','failed','cancelled','expired','uncertain')),
            result TEXT,
            expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '10 minutes',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE(turn_id, call_id)
        );
    """)


def downgrade():
    op.execute(
        "DROP TABLE assistant_actions; DROP TABLE assistant_turns; DROP TABLE assistant_conversations"
    )
