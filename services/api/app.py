from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
from scripts.shared.paths import bootstrap  # noqa: E402

bootstrap()

import contextlib
from contextlib import asynccontextmanager
import logging

import anyio
from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from services.config import DB_POOL_MAX
from services.api.access_logging import (
    MCPProbeContextMiddleware,
    configure_mcp_access_logging,
)
from services.api.mcp_transport import MCPSSECompletionMiddleware
from services.api.operation_context import request_trigger
from services.db import init_db, init_pool, close_pool
from services.db.seed import seed_all
from services.api.routers import harness_router
from services.costs.collector import pinecone_collector

from services.api.routers import (
    action_item_proposals,
    action_items,
    audit,
    chat,
    costs,
    eval_suites as eval_configs,
    evals,
    jobs,
    meetings,
    meeting_analysis,
    memory,
    news_feed,
    plans,
    profile_topics,
    projects,
    profiles,
    proposals,
)
from services.memory.server import mcp as memory_mcp
from services.plans.server import mcp as plans_mcp
from services.harness.server import mcp as harness_mcp
from services.evals.server import mcp as evals_mcp
from services.graphs.server import mcp as graphs_mcp
from services.jobs.server import mcp as jobs_mcp
from services.chat.server import mcp as chat_mcp
from services.news_feed.server import mcp as news_feed_mcp
from services.meetings.server import mcp as meetings_mcp
from services.action_items.server import mcp as action_items_mcp
from services.profiles.server import mcp as profiles_mcp
from services.jobs.scheduler import JobScheduler

MCP_SERVERS = [
    memory_mcp,
    plans_mcp,
    harness_mcp,
    evals_mcp,
    graphs_mcp,
    jobs_mcp,
    chat_mcp,
    news_feed_mcp,
    meetings_mcp,
    action_items_mcp,
    profiles_mcp,
]

# Stateless transports finish after every request, so their INFO cleanup messages are routine noise.
logging.getLogger("mcp.server.streamable_http").setLevel(logging.WARNING)


@asynccontextmanager
async def lifespan(app):
    init_db()
    init_pool()
    # Keep sync-endpoint threadpool concurrency at/below the DB pool size so a
    # burst of DB-backed handlers queues at the threadpool rather than exhausting
    # the pool (which would raise PoolError). The scheduler/graphs use a separate
    # asyncio.to_thread executor bounded by in-flight jobs.
    anyio.to_thread.current_default_thread_limiter().total_tokens = DB_POOL_MAX
    seed_all()
    scheduler = JobScheduler()
    async with contextlib.AsyncExitStack() as stack:
        # Registered first → runs last on shutdown, after the scheduler and MCP
        # sessions that use the pool have stopped.
        stack.callback(close_pool)
        for srv in MCP_SERVERS:
            await stack.enter_async_context(srv.session_manager.run())
        await scheduler.start()
        stack.push_async_callback(scheduler.stop)
        await stack.enter_async_context(pinecone_collector())
        yield


app = FastAPI(
    title="Agent Smith Dashboard",
    lifespan=lifespan,
    dependencies=[Depends(request_trigger)],
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(harness_router, prefix="/api/harness", tags=["harness"])
app.include_router(
    action_items.router, prefix="/api/action-items", tags=["action-items"]
)
app.include_router(memory.router, prefix="/api/memory", tags=["memory"])
app.include_router(meetings.router, prefix="/api/meetings", tags=["meetings"])
app.include_router(
    meeting_analysis.router,
    prefix="/api/meeting-analysis",
    tags=["manual meeting analysis"],
)
app.include_router(profiles.router, prefix="/api/profiles", tags=["profiles"])
app.include_router(projects.router, prefix="/api/projects", tags=["projects"])
app.include_router(
    profile_topics.router, prefix="/api/profiles", tags=["profile discussion topics"]
)
app.include_router(evals.router, prefix="/api/evals", tags=["evals"])
app.include_router(plans.router, prefix="/api/plans", tags=["plans"])
app.include_router(jobs.router, prefix="/api/jobs", tags=["jobs"])
app.include_router(proposals.router, prefix="/api/proposals", tags=["proposals"])
app.include_router(
    action_item_proposals.router,
    prefix="/api/action-item-proposals",
    tags=["action item proposals"],
)
app.include_router(audit.router, prefix="/api/audit", tags=["audit"])
app.include_router(
    eval_configs.router, prefix="/api/eval-configs", tags=["eval-configs"]
)
app.include_router(chat.router, prefix="/api/chat", tags=["chat"])
app.include_router(news_feed.router, prefix="/api/news-feed", tags=["news-feed"])
app.include_router(costs.router, prefix="/api/costs", tags=["costs"])

_mcp_authenticated_mounts = {}
for _srv in MCP_SERVERS:
    _srv.settings.streamable_http_path = "/"
    # Sessions live only in this process, so every restart would answer connected agents'
    # session IDs with 404; no tool here uses per-session state (notifications, progress, sampling).
    _srv.settings.stateless_http = True
    _app = _srv.streamable_http_app()
    _app.router.lifespan_context = None
    _app.add_middleware(MCPSSECompletionMiddleware)
    _mount_path = f"/mcp/{_srv.name.split(' - ')[0]}"
    app.mount(_mount_path, _app)
    _mcp_authenticated_mounts[_mount_path] = _srv.settings.auth is not None
configure_mcp_access_logging(_mcp_authenticated_mounts)
app.add_middleware(
    MCPProbeContextMiddleware, authenticated_mounts=_mcp_authenticated_mounts
)

dist_dir = Path(__file__).resolve().parent.parent / "client" / "dist"
if dist_dir.exists():
    app.mount("/assets", StaticFiles(directory=str(dist_dir / "assets")), name="assets")


def _frontend_file(path: str) -> Path | None:
    try:
        build_root = dist_dir.resolve()
        file_path = (build_root / path).resolve()
        if not file_path.is_relative_to(build_root):
            raise HTTPException(status_code=404)
        return file_path if file_path.is_file() else None
    except (OSError, ValueError):
        raise HTTPException(status_code=404) from None


def _frontend_response(path: Path) -> FileResponse:
    return FileResponse(path, headers={"Cache-Control": "no-cache"})


@app.api_route("/{path:path}", methods=["GET"], include_in_schema=False)
async def spa_fallback(path: str):
    file_path = _frontend_file(path)
    if file_path is not None:
        return _frontend_response(file_path)
    # Machine-readable discovery URLs must never fall back to the dashboard's HTML.
    if path.partition("/")[0] == ".well-known":
        raise HTTPException(status_code=404)
    index_path = _frontend_file("index.html")
    if index_path is not None:
        return _frontend_response(index_path)
    raise HTTPException(status_code=404)


if __name__ == "__main__":
    import uvicorn
    from services.config import DASHBOARD_PORT

    port = int(DASHBOARD_PORT)
    uvicorn.run("services.api.app:app", host="0.0.0.0", port=port, reload=True)
