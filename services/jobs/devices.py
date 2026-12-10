from __future__ import annotations


def validate_device(device: str, *, allow_all: bool = True) -> str:
    if (
        not isinstance(device, str)
        or not 1 <= len(device) <= 100
        or device != device.strip()
        or any(ord(character) < 32 or ord(character) == 127 for character in device)
    ):
        raise ValueError(
            "Job device must be a nonblank name of at most 100 characters without surrounding whitespace or control characters"
        )
    if device == "*" and not allow_all:
        raise ValueError("Use All devices explicitly instead of '*' in allowed_devices")
    return device


def validate_devices(devices: list[str], *, allow_all: bool = False) -> list[str]:
    if not isinstance(devices, list) or len(devices) > 100:
        raise ValueError("allowed_devices must be an array of at most 100 device names")
    names = [validate_device(device, allow_all=allow_all) for device in devices]
    if len(set(names)) != len(names):
        raise ValueError("allowed_devices must contain unique device names")
    if "*" in names and len(names) != 1:
        raise ValueError("All devices cannot be combined with individual devices")
    return names


def creation_devices(
    scope: str, allowed_devices: list[str] | None, current_device: str
) -> list[str]:
    if scope == "selected_devices":
        return validate_devices(allowed_devices)
    if allowed_devices is not None:
        raise ValueError("allowed_devices requires device_scope='selected_devices'")
    if scope == "this_device":
        return [validate_device(current_device, allow_all=False)]
    if scope == "all_devices":
        return ["*"]
    raise ValueError(
        "device_scope must be this_device, selected_devices or all_devices"
    )


def validate_config(fields: dict) -> None:
    if set(fields) - {"device", "repo", "enabled", "exclude"}:
        raise ValueError(
            "Only device, repo, enabled and exclude can change in a job configuration"
        )
    if "device" in fields:
        validate_device(fields["device"])
    if "repo" in fields and (
        not isinstance(fields["repo"], str)
        or not fields["repo"].strip()
        or any(ord(character) < 32 for character in fields["repo"])
    ):
        raise ValueError(
            "Job repository must be a nonblank string without control characters"
        )
    for field in ("enabled", "exclude"):
        if field in fields and type(fields[field]) is not bool:
            raise ValueError(f"Job configuration {field} must be a boolean")
