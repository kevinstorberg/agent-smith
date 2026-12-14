"""The improve graph's proposal staging tool.

``build_file_proposal_tool`` validates through
``stage_proposal`` (the LLM trust boundary) and stages into an in-memory
collector — nothing persists until the graph's persist node runs.
"""

from __future__ import annotations

from langchain_core.tools import tool


def build_file_proposal_tool(collector: dict, max_proposals: int):
    """A file_proposal tool bound to this run's collector.

    Validation errors come back as the tool result so the agent can
    self-correct; the collector is keyed by fingerprint so re-filings during
    rubric revision loops stay idempotent.
    """

    @tool
    def file_proposal(
        target_kind: str,
        action: str,
        target_name: str,
        title: str,
        rationale: str,
        evidence: list[dict] | None = None,
        body: str | None = None,
        project: str | None = None,
        schedule_config: dict | None = None,
        input_params: dict | None = None,
        description: str | None = None,
    ) -> str:
        """File one improvement proposal for user review.

        target_kind: 'rule' | 'skill' | 'hook' | 'job'. action: 'create' | 'update'.
        For rule/skill/hook provide the FULL proposed markdown `body` (for updates,
        the complete new body, not a diff). For jobs provide `schedule_config` /
        `input_params` / `description` (all for create; the changed ones for update).
        evidence: [{"source": "plan"|"memory", "id": "...", "note": "..."}] citing the
        plans/memories that motivated this. Returns a confirmation or the specific
        validation error to fix.
        """
        from services.proposals.service import stage_proposal

        if len(collector) >= max_proposals:
            return (
                f"Proposal limit reached ({max_proposals}); do not file more this run."
            )
        try:
            staged = stage_proposal(
                {
                    "target_kind": target_kind,
                    "action": action,
                    "target_name": target_name,
                    "title": title,
                    "rationale": rationale,
                    "evidence": evidence or [],
                    "body": body,
                    "project": project,
                    "schedule_config": schedule_config,
                    "input_params": input_params,
                    "description": description,
                }
            )
        except ValueError as exc:  # includes DuplicateProposalError
            return f"Proposal rejected: {exc}"
        collector[staged["fingerprint"]] = staged
        return f"Staged proposal '{title}' ({action} {target_kind} '{target_name}')."

    return file_proposal
