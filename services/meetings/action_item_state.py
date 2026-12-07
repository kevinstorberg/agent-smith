from __future__ import annotations


def current_checkpoint(record: dict | None) -> bool:
    if not record:
        return False
    try:
        validate_checkpoint(record["action_items_artifact"], record)
        snapshot = record["snapshot"]
        return (
            snapshot["available"]
            and record["source_revision"] == snapshot["revision"]
            and record["source_hash"] == snapshot["content_hash"]
        )
    except (KeyError, TypeError, ValueError):
        return False


def can_resume(record: dict | None) -> bool:
    return bool(
        current_checkpoint(record)
        and not record["running"]
        and record["action_items_status"] in {"pending", "failed"}
        and record.get("action_items_error") != "ValueError"
        and record["action_items_artifact"].get("version") == 2
        and record["action_items_artifact"].get("phase")
        in {"generated", "filtering", "publishing"}
    )


def validate_coverage_shape(prior: dict) -> None:
    if (
        not isinstance(prior, dict)
        or not isinstance(prior.get("covered_keys"), list)
        or any(not isinstance(key, str) for key in prior["covered_keys"])
        or len(prior["covered_keys"]) != len(set(prior["covered_keys"]))
        or type(prior.get("complete")) is not bool
        or not isinstance(prior.get("results"), list)
        or any(not isinstance(item, dict) for item in prior["results"])
    ):
        raise ValueError("Saved Action Item semantic coverage is invalid")


def validate_checkpoint(artifact: dict, record: dict) -> None:
    items, offset = artifact.get("items"), artifact.get("offset")
    snapshot = artifact.get("input_snapshot")
    if (
        artifact.get("version", 1) not in {1, 2}
        or (
            artifact.get("version") == 2
            and artifact.get("phase")
            not in {"generated", "filtering", "publishing", "done"}
        )
        or not isinstance(items, list)
        or (artifact.get("version", 1) == 1 and len(items) > 20)
        or any(not isinstance(item, dict) for item in items)
        or type(offset) is not int
        or not 0 <= offset <= len(items)
        or type(artifact.get("total_units")) is not int
        or artifact.get("total_units") != len(items)
        or not isinstance(artifact.get("published_ids"), list)
        or any(
            type(key) is not int or key <= 0
            for key in artifact.get("published_ids", [])
        )
        or type(artifact.get("skipped_count")) is not int
        or not 0 <= artifact["skipped_count"] <= offset
        or not isinstance(snapshot, dict)
        or snapshot.get("id") != record["meeting_id"]
        or type(snapshot.get("revision")) is not int
        or snapshot.get("revision") != record["source_revision"]
        or snapshot.get("content_hash") != record["source_hash"]
        or snapshot.get("summary_text") != record["snapshot"]["summary_text"]
        or artifact.get("input_hash") != record["source_hash"]
    ):
        raise ValueError(
            "Saved Action Item checkpoint is invalid; generate fresh proposals"
        )
    if "filter" in artifact:
        filtering = artifact["filter"]
        if not isinstance(filtering, dict) or not isinstance(
            filtering.get("candidates"), dict
        ):
            raise ValueError("Saved Action Item semantic coverage is invalid")
        candidate_ids = {str(index) for index in range(len(items))}
        for index, prior in filtering["candidates"].items():
            if index not in candidate_ids:
                raise ValueError("Saved filter decision belongs to another candidate")
            validate_coverage_shape(prior)
