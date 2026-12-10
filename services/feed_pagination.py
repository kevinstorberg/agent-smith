FEED_PAGE_SIZE = 20


def validate_feed_limit(limit: int) -> int:
    if (
        isinstance(limit, bool)
        or not isinstance(limit, int)
        or not 1 <= limit <= FEED_PAGE_SIZE
    ):
        raise ValueError(f"limit must be an integer between 1 and {FEED_PAGE_SIZE}")
    return limit
