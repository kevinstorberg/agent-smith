from __future__ import annotations

from copy import deepcopy
from importlib.metadata import version

from services.action_items import matching, proposal_corpus, proposals
from services.action_items.proposal_contracts import ActionItemCandidate
from services.config import MEMORY_EMBEDDING_DIMENSION, MEMORY_EMBEDDING_MODEL
from services.memory.db import get_embeddings, get_memory_token_budget
from services.meetings import action_item_filter
from services.meetings.action_item_state import (
    validate_checkpoint,
    validate_coverage_shape,
)
from services.proposals.errors import ProposalConflictError

from services.meetings import action_item_analysis, action_item_db, processing
from services.meetings.digestion import configured_sources
from services.meetings.service import run_db


class ActionItemRun(processing.ProcessingRun):
    def __init__(
        self, source: str | None = None, *, deadline: float | None = None
    ) -> None:
        super().__init__(
            action_item_db.release_owner, get_record=action_item_db.get_record
        )
        self.owner = "v2:" + self.owner
        self.source = source
        self.graph_deadline = deadline
        self.report: dict = {"outcome": "idle"}

    async def __aenter__(self):
        await super().__aenter__()
        if self.graph_deadline is not None:
            self.deadline = min(self.deadline, self.graph_deadline)
        return self

    async def prepare(self) -> None:
        identities = list(configured_sources(self.source))
        self.record = await run_db(action_item_db.claim, identities, self.owner)

    async def generate_candidates(self) -> None:
        if self.record:
            await self.run_stage(
                "action_items",
                self.report,
                self._generate,
                action_item_db.record_failure,
            )
            self.record = await run_db(
                action_item_db.get_record, self.record["meeting_id"]
            )
            artifact = self.record["action_items_artifact"]
            self.report["diagnostics"] = artifact.get("diagnostics", {"events": []})
            if artifact.get("version") == 2:
                self.report.update(
                    phase=artifact["phase"], generated=len(artifact["items"])
                )

    async def filter_candidates(self) -> None:
        if self.report.get("outcome") == "failed":
            return
        if self.record and self.record["action_items_artifact"].get("phase") in {
            "generated",
            "filtering",
            "publishing",
        }:
            await self.run_stage(
                "action_items",
                self.report,
                self._filter_and_publish,
                action_item_db.record_failure,
            )
            self.record = await run_db(
                action_item_db.get_record, self.record["meeting_id"]
            )
            self.report["diagnostics"] = self.record["action_items_artifact"].get(
                "diagnostics", {"events": []}
            )
            self.report["phase"] = self.record["action_items_artifact"].get(
                "phase", "generation"
            )

    async def generate_proposals(self) -> None:
        await self.generate_candidates()
        await self.filter_candidates()

    async def _generate(self, record: dict, *, deadline: float) -> None:
        key = record["meeting_id"]
        artifact = deepcopy(record["action_items_artifact"])
        if "items" in artifact:
            validate_checkpoint(artifact, record)
            if artifact.get("version") == 2:
                return
            completed_prefix = artifact["offset"]
            remaining = artifact["items"][completed_prefix:]
            artifact.update(
                version=2,
                phase="generated",
                work_units=completed_prefix + 1,
                items=remaining,
                offset=0,
                total_units=len(remaining),
                legacy_prefix_count=completed_prefix,
                legacy_skipped_count=artifact["skipped_count"],
                skipped_count=0,
            )
            await run_db(action_item_db.save_progress, key, self.owner, artifact)
            return

        async def validate_source() -> None:
            await run_db(action_item_db.assert_current, key, self.owner)

        async def record_context(diagnostics: dict) -> None:
            self.report["context"] = diagnostics
            self.report["diagnostics"] = await run_db(
                action_item_db.record_diagnostic,
                key,
                self.owner,
                "context_ready",
                **diagnostics,
            )

        inventory, projects = await run_db(action_item_db.inventory)
        snapshot = deepcopy(record["snapshot"])
        self.report["diagnostics"] = await run_db(
            action_item_db.record_diagnostic,
            key,
            self.owner,
            "started",
            inventory_count=len(inventory),
        )
        result = await action_item_analysis.analyze_action_items(
            snapshot,
            inventory,
            [],
            projects,
            deadline=deadline,
            validate_context=validate_source,
            on_context=record_context,
            require_full_context=bool(
                artifact.get("context_recovery", {}).get("require_full_context")
            )
            and artifact.get("context_recovery", {}).get("source_hash")
            == record["source_hash"],
        )
        artifact = {
            "version": 2,
            "phase": "generated",
            "items": result["items"],
            "reason": result.get("reason", ""),
            "input_snapshot": snapshot,
            "input_hash": record["source_hash"],
            "total_units": len(result["items"]),
            "offset": 0,
            "work_units": 1,
            "published_ids": artifact.get("published_ids", []),
            "skipped_count": 0,
        }
        await run_db(action_item_db.save_progress, key, self.owner, artifact)
        self.report["diagnostics"] = await run_db(
            action_item_db.record_diagnostic,
            key,
            self.owner,
            "generated",
            candidate_count=len(result["items"]),
        )

    async def _filter_and_publish(self, record: dict, *, deadline: float) -> None:
        key = record["meeting_id"]
        artifact = deepcopy(record["action_items_artifact"])
        validate_checkpoint(artifact, record)
        candidates = artifact["items"]
        corpus = await run_db(proposal_corpus.snapshot)
        if _grounding_changed(candidates, corpus):
            await run_db(
                action_item_db.save_progress,
                key,
                self.owner,
                {
                    "published_ids": artifact.get("published_ids", []),
                },
            )
            raise ProposalConflictError(
                "Action Item target or project grounding changed; regenerate current candidates"
            )
        dismissed = proposals.dismissed_candidate_indices(
            artifact["input_snapshot"], candidates, corpus
        )
        if not candidates:
            result = {"keep": [], "supersede": [], "decisions": {}}
        else:
            embeddings = await run_db(get_embeddings)
            budget = await run_db(get_memory_token_budget)
            fingerprint = matching.digest(
                {
                    "model": MEMORY_EMBEDDING_MODEL,
                    "dimensions": MEMORY_EMBEDDING_DIMENSION,
                    "tokens": budget.max_tokens,
                    "special_tokens": budget.special_tokens,
                    "versions": {
                        name: version(name)
                        for name in (
                            "sentence-transformers",
                            "transformers",
                            "langchain-huggingface",
                        )
                    },
                    "policy": [
                        matching.POLICY_VERSION,
                        matching.COSINE_FLOOR,
                        matching.LEXICAL_FLOOR,
                    ],
                }
            )
            batch_records = [
                {"key": f"candidate:{index}", "kind": "candidate", "data": item}
                for index, item in enumerate(candidates)
            ]
            records = [*corpus["records"], *batch_records]
            search = await run_db(
                matching.search,
                candidates,
                records,
                embeddings=embeddings,
                budget=budget,
                dimensions=MEMORY_EMBEDDING_DIMENSION,
            )
            cache = artifact.get("filter", {}).get("candidates", {})
            by_key = {item["key"]: item for item in records}
            pending, retained = {}, {}
            for index, item in enumerate(candidates):
                identity = str(index)
                keys = sorted(hit["key"] for hit in search["hits"][identity])
                input_key = matching.digest(
                    [
                        item,
                        fingerprint,
                        {
                            name: matching.comparison_digest(by_key[name])
                            for name in keys
                        },
                        [
                            {"id": project["id"], "name": project["name"]}
                            for project in corpus["projects"]
                        ],
                    ]
                )
                prior = cache.get(identity, {})
                if prior.get("input_key") != input_key:
                    prior = {
                        "input_key": input_key,
                        "covered_keys": [],
                        "results": [],
                        "complete": False,
                    }
                _validate_coverage(
                    prior, item, index, keys, by_key, artifact["input_snapshot"]
                )
                retained[identity] = prior
                if not prior["complete"]:
                    pending[identity] = [
                        hit
                        for hit in search["hits"][identity]
                        if hit["key"] not in prior["covered_keys"]
                    ]
            artifact["phase"] = "filtering"
            artifact["filter"] = {
                "fingerprint": fingerprint,
                "manifest": corpus["manifest"],
                "digest": corpus["digest"],
                "candidates": retained,
                "scored_records": search["scored_records"],
                "encoded_chunks": search["encoded_chunks"],
            }
            if pending:
                windows = action_item_filter.windows(
                    artifact["input_snapshot"],
                    candidates,
                    records,
                    pending,
                    candidate_ids=[int(index) for index in pending],
                )
                saved_windows = 0
                for data in windows:

                    async def validate_source():
                        await run_db(action_item_db.assert_current, key, self.owner)

                    try:
                        outcome = await action_item_filter.analyze_window(
                            artifact["input_snapshot"],
                            data,
                            deadline=deadline,
                            validate_context=validate_source,
                        )
                    except Exception as error:
                        if (
                            not saved_windows
                            or processing.failure_category(error)
                            != "ModelCallTimeoutError"
                        ):
                            raise
                        await validate_source()
                        return
                    decisions = [
                        action_item_filter.FilterDecision.model_validate(item)
                        for item in outcome["items"]
                    ]
                    if error := action_item_filter.validate_decisions(decisions, data):
                        raise ValueError(error)
                    for item in decisions:
                        identity = str(item.candidate_id)
                        previous = retained[identity]
                        previous["results"].append(item.model_dump())
                        previous["covered_keys"] = sorted(
                            set(previous["covered_keys"])
                            | set(action_item_filter.comparison_keys(item))
                        )
                        required = {hit["key"] for hit in search["hits"][identity]}
                        previous["complete"] = set(previous["covered_keys"]) == required
                    artifact["work_units"] = artifact.get("work_units", 1) + 1
                    await run_db(
                        action_item_db.save_progress, key, self.owner, artifact
                    )
                    saved_windows += 1
            for identity, item in retained.items():
                if not item["complete"]:
                    raise ValueError(
                        "Action Item filter did not cover every relevant comparison"
                    )
            try:
                result = action_item_filter.reduce_decisions(
                    candidates,
                    records,
                    [{"items": item["results"]} for item in retained.values()],
                    dismissed=dismissed,
                )
            except action_item_analysis.ActionItemAnalysisError:
                # Replaying an unsafe semantic verdict cannot resolve it on retry.
                artifact["filter"]["candidates"] = {}
                await run_db(action_item_db.save_progress, key, self.owner, artifact)
                raise
        artifact["phase"] = "publishing"
        await run_db(action_item_db.save_progress, key, self.owner, artifact)
        published = await run_db(
            proposals.publish_filtered_batch,
            artifact["input_snapshot"],
            candidates,
            result,
            expected_digest=corpus["digest"],
            artifact=artifact,
            lease_owner=self.owner,
        )
        if published["stale"]:
            if _grounding_changed(candidates, published["corpus"]):
                artifact = {"published_ids": artifact.get("published_ids", [])}
            else:
                artifact["phase"] = "filtering"
            await run_db(action_item_db.save_progress, key, self.owner, artifact)
            raise ProposalConflictError(
                "Action Item corpus changed; recheck affected candidate comparisons"
            )
        self.report.update(
            outcome="done",
            phase="done",
            generated=len(candidates),
            proposals=published["proposals"],
            skipped=published["skipped"],
            superseded=published["superseded"],
        )


def _grounding_changed(candidates: list[dict], corpus: dict) -> bool:
    tasks = {
        record["data"]["id"]: record["data"]
        for record in corpus["records"]
        if record["kind"] == "task"
    }
    projects = {project["name"] for project in corpus["projects"]}
    for raw in candidates:
        item = ActionItemCandidate.model_validate(raw)
        project = item.changes.get("project")
        if project is not None and project not in projects:
            return True
        if item.action == "update" and (
            item.target_id not in tasks
            or tasks[item.target_id]["revision"] != item.expected_revision
        ):
            return True
    return False


def _validate_coverage(
    prior: dict,
    candidate: dict,
    index: int,
    keys: list[str],
    records: dict,
    snapshot: dict,
) -> None:
    validate_coverage_shape(prior)
    if set(prior["covered_keys"]) - set(keys) or (
        prior["complete"]
        and (set(prior["covered_keys"]) != set(keys) or not prior["results"])
    ):
        raise ValueError("Saved Action Item semantic coverage is invalid")
    covered = set()
    for raw in prior["results"]:
        item = action_item_filter.FilterDecision.model_validate(raw)
        explicit = set(action_item_filter.comparison_keys(item))
        if explicit - set(keys) or explicit & covered:
            raise ValueError("Saved filter decisions have invalid comparison coverage")
        covered.update(explicit)
        data = {
            "candidates": [candidate],
            "meeting_snapshot": snapshot,
            "candidate_ids": [0],
            "comparison_records": [records[key] for key in explicit],
            "comparison_pairs": {"0": sorted(explicit)},
        }
        if item.candidate_id != index:
            raise ValueError("Saved filter decision belongs to another candidate")
        item = item.model_copy(update={"candidate_id": 0})
        if error := action_item_filter.validate_decisions([item], data):
            raise ValueError(error)
    if covered != set(prior["covered_keys"]):
        raise ValueError("Saved filter coverage requires explicit comparison decisions")
