"""The dashboard and its built-in assistant share the same native MCP servers."""


def native_servers():
    from services.memory.server import mcp as memory
    from services.plans.server import mcp as plans
    from services.harness.server import mcp as harness
    from services.evals.server import mcp as evals
    from services.graphs.server import mcp as graphs
    from services.jobs.server import mcp as jobs
    from services.chat.server import mcp as chat
    from services.news_feed.server import mcp as news_feed
    from services.meetings.server import mcp as meetings
    from services.action_items.server import mcp as action_items
    from services.profiles.server import mcp as profiles

    return {
        server.name.split(" - ")[0]: server
        for server in (
            memory,
            plans,
            harness,
            evals,
            graphs,
            jobs,
            chat,
            news_feed,
            meetings,
            action_items,
            profiles,
        )
    }
