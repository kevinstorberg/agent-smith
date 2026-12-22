<img src="assets/agent_smith_logo_white_thick.svg" alt="AgentSmith" width="120" align="left" style="margin-right: 20px; margin-bottom: 10px;"/>

# agent-smith

A single harness for managing rules, skills, and MCP servers across multiple AI coding agents.
One source of truth, synced everywhere.

Agent context handling and copyable **DO NOT TRUNCATE** skill instructions are documented
in [Agent context](docs/agent-context.md).

The Dashboard's **Costs** tab shows current-month AWS charges and forward Pinecone usage estimates; see [Cost tracking](docs/costs.md) for environment settings and billing details.

## Quick Start

```sh
./setup.sh                   # once: Python + frontend dependencies
./run.sh
```

Requires Python 3.13, Node 22.12 or newer, Git, `lsof`, and `ps`. `./setup.sh` installs application dependencies into `.venv`,
evaluation dependencies into `.venv-evals`, and frontend dependencies into
`services/client/node_modules`. Each normal launch satisfies the current Python
requirements before migrations or server startup, so pulling new dependencies does
not require a manual install. Already satisfied packages are retained without upgrades;
`./setup.sh --refresh` explicitly requests upgrades. This does not prune extra packages.
Installation or dependency conflicts stop startup visibly. Initial setup still creates
the Python environments and foundational startup dependencies.
DeepEval and the embedding stack require incompatible Click versions, so they run in
separate environments. On existing installations, run `./setup.sh` once: it verifies
the evaluation environment before removing legacy DeepEval from the application
environment and installing patched Transformers. Startup detects unmigrated installs
and asks for setup before changing application dependencies.
`./run.sh` starts production from a clean `main` checkout: it activates the virtual
environment, validates configuration and tools, fetches `origin/main`, and verifies
that the checkout can fast-forward before stopping anything. It then stops this
checkout's same-mode launcher and captured listeners on the selected API port,
fast-forwards to the fetched commit, and re-executes the updated launcher. The actual
launch child upgrades the configured production database through the existing
confirmed Alembic entry point, builds the frontend when inputs changed, and supervises
the dashboard + API + MCP on port 7654. Running this production start command therefore
authorizes forward migrations against its validated configured database.

Feature branches, detached HEADs, dirty checkouts, and local commits ahead of or
diverged from `origin/main` fail before service shutdown; nothing is stashed, reset,
or switched automatically. Another active mode in the same checkout also blocks
startup. Initial preflight failures leave the current service untouched; failures
after shutdown require correction and a rerun. There is no automatic schema downgrade.
Preflight also makes a bounded read-only `SELECT 1` connection to the validated
database target, so unreachable databases or rejected credentials fail before shutdown.
Generate the ERD separately with `./erd.sh` (requires native Graphviz).

```sh
./run.sh dev                 # same backend configuration on 7654, Vite UI on 4321
./run.sh -d                  # production in the background (restarts it if running)
./run.sh --status            # inspect production process
./run.sh --stop              # graceful shutdown of this checkout's production process
./run.sh dev --stop          # stop this application instance
./run.sh -nc                 # force frontend rebuild; also accepts --rebuild
./run.sh --help              # help without activation, Git, or startup requirements
```

Activation defaults to `.venv/bin/activate` in this checkout.
Override it with `AGENT_SMITH_VENV_ACTIVATE`; paths containing spaces are supported.
Explicit `AGENT_SMITH_PYTHON` and `LAUNCH_PYTHON` interpreter overrides remain supported.
Help, status, and stop bypass activation and Git/update prerequisites.

Both launch modes use `.env.default` plus one ignored `.env`; `dev` changes the frontend
workflow and uses the same database, credentials, backend port, and process lock.
It is a live application mode, so use a separate checkout with its own `.env` when
working against different resources. Override ports with `DASHBOARD_PORT` and
`DEV_FRONTEND_PORT`. Servers bind to loopback unless `DASHBOARD_HOST` is configured.
Background readiness/failures are recorded in `.runtime/production.log`.

### Action logs

Meaningful HTTP, MCP, graph, agent-tool, job and provider calls log before the
attempt using `TOOL ACTION [BILLABLE|NONBILLABLE|BILLABLE?]`:

```text
MEMORY SEARCH [BILLABLE]
PINECONE QUERY [BILLABLE]
ACTION ITEM CREATE [NONBILLABLE]
MODEL GENERATE [BILLABLE]
JOB RUN [BILLABLE?]
COMMAND RUN [BILLABLE?]
```

Each line also carries safe trigger and correlation metadata. `[BILLABLE]` means
potentially chargeable, not a confirmed dollar charge. Known local CRUD calls are
`[NONBILLABLE]`; unknown tools, mixed job costs and unclassified future actions stay
`[BILLABLE?]`. Memory operations capture their backend for the operation: Pinecone
is potentially billable; local LanceDB and PostgreSQL vector work are nonbillable.
Adapters avoid repeating the same logical action, while every real provider
attempt remains visible beneath it. SDK calls can include configured retries,
and a command may invoke services outside this process.

Logs appear in the server terminal, or `.runtime/production.log` after `./run.sh -d`:

```sh
tail -f .runtime/production.log | rg '\[(BILLABLE\??|NONBILLABLE)\]'
```

Follow `request_id`, `graph_run_id`, `job_id` / `execution_id`, or `meeting_id` to
identify the caller. `trigger`, `origin`, `stage`, `reason`, `attempt` and
`parent_event_id` explain the cause when available. MCP calls include their tool
and advertised client name; stateless clients may remain `unknown`. Old meeting
requests without recorded cause also remain `unknown` rather than inventing a reason.
`WORK` decision records explain eligibility and skips;
meeting import `processed_refs` counts provider references, not model calls.

Routine completion records are DEBUG, with the same action prefix; normal INFO
output has no `BILLABLE START` or `BILLABLE END` prefixes or duplicate success lines.
Safe failure/timeout diagnostics remain warnings. Enable DEBUG for
`agent_smith.billable`, `agent_smith.action` and `agent_smith.work` in the logging
configuration to inspect terminal outcomes, duration and returned provider usage.
Structured phase/correlation attributes remain available to log handlers.

An action entry proves an attempt, not success. A stopped process can lose its
terminal observation, and an asynchronous Pinecone result remains pending until
its consumer observes completion. Wait timeouts on still-running futures do not
emit a false terminal failure. Model truncation or application validation may
reject a response after a successful SDK operation.
Events contain identifiers, counts and status codes, never prompts, meeting text,
memory content, command strings, tool arguments, response bodies or exception text.
Cold Hugging Face initialization is local-only when offline mode is enabled;
otherwise cache-versus-download cost stays unknown, without implying paid remote
embedding generation. Standalone audit-hook POSTs use the same labels, remain
stdlib-only and fail-open, and keep stdout empty.

### Startup recovery

Startup reports `PREFLIGHT`, `STOPPING`, `UPDATING`, `REEXECUTING`, `MIGRATING`,
`BUILDING`, and `STARTING` stages with the API port. `STARTING` hands off to supervision;
background launch still reports that startup began, not that application readiness
has been proved. Inspect `.runtime/<environment>.log` after a detached start.
During detached migration/build, `--status` reports startup preparation when no mode
process record exists and points to the runtime logs. `--stop` refuses to race active
preparation and sends no extra signals; inspect the log or wait for preparation to finish.

The fetched commit and listener process identities are snapshots. Each process is
rechecked immediately before SIGTERM and, after a bounded wait, SIGKILL; only those
captured PIDs still listening on the exact port can be signaled. Observed replacement
or PID reuse aborts cleanup before signaling that identity; POSIX PID signaling still
has a small non-atomic observation/signal boundary. Ownership and inspection failures stop startup. Hidden listeners
on wildcard or loopback hosts are detected by bind probes when `lsof` returns no
listeners; other specific-interface listeners require visible `lsof` ownership.
No process-group-wide port cleanup or privilege escalation is used.

Updated code reloads defaults and validates configuration using the original explicit
environment, so values from the old checkout are not frozen into the new launch.
A checkout-wide startup lock remains inherited across re-exec and detached handoff
until migration/build and process-record preparation complete; another start fails
instead of preparing the same checkout concurrently. The normal mode lock continues
protecting the running service. Do not delete lock files to bypass an active startup.

- `PREFLIGHT`: correct the branch/local changes, activation path, tools, Git access,
  or configuration, then rerun; the service has not been stopped.
- `STOPPING`: inspect the reported port/PID and the existing launcher log; resolve
  ownership or a replacement listener explicitly before retrying.
- `UPDATING` or `REEXECUTING`: the previous service may be stopped; inspect `git status`
  and the updated configuration, correct the reported issue without discarding work,
  and rerun from clean `main`.
- `MIGRATING`: inspect database migration state and backups; correct forward rather
  than automatically downgrading or restoring old source against a changed schema.
- `BUILDING`: correct dependencies/build errors and rerun; the source and database
  may already be updated. A rerun rechecks the fetched commit and Alembic head.

Development starts retain Uvicorn reload and Vite HMR; development migrations remain
in application startup rather than running twice through the production launcher path.

Typed resource searches and text filters request automatically after a 300ms pause,
including Rules, Plans, Meetings, Profiles, Memory and person pickers. Select and checkbox
filters apply immediately. Changing criteria returns to the first page and ignores late
responses from earlier searches.

Agents connect to individual MCP endpoints at
`http://localhost:<DASHBOARD_PORT>/mcp/<server>/`, such as `/mcp/memory/`.
Tool requests use POST with `Accept: application/json, text/event-stream`.
Optional GET event streams require `Accept: text/event-stream`; requests without it
receive 406. The local servers do not require OAuth, so unsupported discovery URLs
under `/.well-known/` return 404. Expected OAuth/OpenID discovery probes and GET requests
without the SSE Accept header on unauthenticated MCP endpoints are recorded at DEBUG level;
their HTTP responses are unchanged. Other 404s, 406 failures, warnings and errors remain visible. Routine stateless transport
cleanup messages are quieted.

## Structure

```text
assets/              # static assets (images, etc.)
docs/                # generated artifacts (ERD, etc.)
evals/               # LLM-as-judge evaluation framework (DeepEval + G-Eval)
scripts/             # sync, generation, and shared utilities
services/
  action_items/      # shared to-do list, persistence, and MCP tools
  api/               # FastAPI app, routers, models, validators
  chat/              # shared Chat Rooms service and agent MCP tools
  client/            # React dashboard (Vite + TypeScript)
  db/                # Postgres connection + Alembic migrations
  memory/            # vector memory + MCP tools (pgvector, LanceDB, or Pinecone)
```

## Repository cleanup

Preview GitHub-confirmed merged branches and linked worktrees with
`python scripts/repos.py /absolute/repository/path`.
Add `--execute` to remove eligible targets, `--force` to include dirty merged
worktrees, and `--delete-remote` to include origin branches.
JSON results go to stdout; each attempted removal and its result go to stderr.
Keep redirected reports outside worktrees being removed.

Git, authenticated `gh`, and `lsof` are required. Cleanup preserves protected and
current checkouts, active processes, referenced dependencies, locked or symbolic
worktrees, open/unmerged PRs, and tips outside the final merged proof.
Force changes only the dirty-file check, including ignored files.
Live checks and expected-head leases reject changed targets; the report records
skips and partial failures without retrying. Superseded experimental snapshots
can remain even when their patches resemble merged work.

## Harness

Rules, skills, tools, hooks, and sub-agents are stored in Postgres with versioning and
per-agent assignment. Each item has one or more **deployment configs** (`harness_configs`)
that control where it syncs — scoped by device (`DEVICE_NAME`) and repo (absolute path).
Configs can be additive (include) or subtractive (exclude). Managed via the dashboard UI
or MCP tools.

## Sync

```sh
./sync.sh
```

Reads harness items from the database, resolves deployment configs, and writes to each
agent's config files — globally (`~/.claude/`, `~/.codex/`, `~/.gemini/`) or per-repo
(e.g., `<repo>/.claude/rules/`).

- **compose** — concatenates rules into a single markdown file
- **copy** — syncs skill subdirectories to the agent's skills directory
- **merge** — merges MCP server configs into the agent's settings file
- **agents** — syncs sub-agent definitions as markdown files with YAML frontmatter

Supports Claude, Codex, and Gemini. Only writes when content has changed. Set
`DEVICE_NAME` in your environment's `.env.*` file to enable device-scoped filtering.

## Action items

Open **Action items** (`/action-items`) to create tasks, edit their Markdown descriptions,
complete or reopen them, and search by title or description. Project and tag filters apply
before pagination; all selected tags must match. **Open**, **Completed**, and **All** have
separate default sorts. Drag the handle in the Open/manual-order view, including filtered results, to change
the shared queue. Dropping at the bottom of a page places a task after that page's last
visible neighbor, preserving the order of tasks on other pages.

The dashboard and agents use the same records. `/mcp/action-items/` exposes
`action_item_list`, `action_item_get`, `action_item_create`, `action_item_update`,
`action_item_delete`, and `action_item_move`. Update accepts `changes`, including the
current `expected_revision` and explicit `status: "completed"` or `"open"`. Moves take
the source revision and exactly one `before_id` or `after_id`. Reread after a conflict.
Creation accepts an optional UUID `request_id`: reuse the same ID and original input
after an uncertain failure to retrieve the existing task without duplicating or resetting
it. Deleted request IDs remain reserved. No meeting graph or model call runs as a side
effect of managing tasks.

Use **New Epic** in the saved list to create a collapsible group, including an empty
or single-item Epic. An item's **Move to Epic** control selects an existing Epic,
creates one inline, or removes its membership. Epic headers offer rename and removal;
removing an Epic keeps its Action Items and unwraps them into the same root position.
Epics have one level and move alongside standalone Action Items. Child order is separate
from root order; completing an item keeps its membership, and reopening appends it inside
that Epic. Projects and tags remain independent of Epic membership.

The grouped screen applies filters to children, then paginates complete root groups;
an Epic is never split across pages. Its matching count distinguishes visible children
from its complete membership. Empty or completed-only Epic headers remain manageable in
unfiltered Open. Title sorts by Epic names, Updated uses the latest group/member update,
and Newest uses the group's creation time. Due uses the earliest matching deadline,
Completed the latest completion, and Project/Tags the smallest nonempty matching value;
missing values sort last. These views do not change saved manual order.

`GET /api/action-items/queue` supplies grouped roots and complete structural snapshots;
`/api/action-items/epics` manages Epics, `POST /api/action-items/{id}/epic` explicitly
changes membership, and `POST /api/action-items/queue/move` reorders root groups or
same-Epic children. Mutations require current revisions and relevant membership snapshots.
The existing task REST/MCP list/get responses remain flat and retain their exact fields;
manual task priority flattens the group order. Existing task moves work within one sibling
scope. A cross-Epic/root move conflicts instead of silently changing membership or moving
other items; change membership explicitly through the Epic UI or MCP tools. Meeting analysis
does not assign Epics.

Agents can manage the same groups through `/mcp/action-items/`: `action_item_epic_list`,
`action_item_epic_create`, `action_item_epic_rename`, and `action_item_epic_delete` manage
Epic lifecycle; `action_item_set_epic` assigns, moves, or ungroups existing tasks without
creating replacement tasks. `action_item_queue_list(filters={"status":"all"})` returns
grouped tasks and the current revisions/cohorts needed for mutations. Refresh these snapshots
after each change. `action_item_queue_move` reorders root groups or sibling tasks within
an Epic; `action_item_move` also supports same-Epic task ordering. Epic creation requires
a UUID `request_id`; replay the original input after an uncertain response. Removing an
Epic preserves its tasks. These explicit agent operations do not run meeting analysis.

The Epic migration moves global ordering into one queue-entry table while preserving task
IDs, fields, creation receipts, timestamps, revisions, and profile discussion order. Stop
writers, migrate, and restart the updated application together; mixed-version writers are
unsupported. Downgrade reconstructs the old order only when no Epic history exists and
refuses to discard existing Epics or memberships.

Projects have an independent catalog with immutable IDs and exact, case-sensitive names;
tags remain separate labels. `GET`/`POST /api/action-items/projects` and
`action_item_project_list`/`action_item_project_create` list or create groups without tasks.
Task APIs retain their existing `project` string input/output and create missing projects
inside the task transaction. `unassigned=true` selects tasks without a project and cannot
combine with `project`. `DELETE /api/action-items/projects/{id}` and
`action_item_project_delete` remove only projects with no references, including deleted tasks.

The Projects tab strip offers **All projects**, **Unassigned**, and every saved group,
independently of status and tags. Use **New project** to create an empty group; select a
group to see **Delete project**. Arrow keys, Home, and End navigate the horizontally
scrolling groups. Real groups named "Unassigned" or "All projects" use a **Project:** prefix.
New tasks default to the selected group, and task editors offer the same project picker.
Project scope persists with the other view preferences and can be shared in the URL.

The project-catalog migration exactly backfills legacy names, then replaces stored task
names with project IDs. Deploy the schema and updated backend together; the previous
backend still expects the old column. Downgrade restores the original project strings.

Global tasks accept an optional `due_at` timestamp with an explicit timezone, such as
`2026-11-06T17:00:00Z`. The database and API use UTC. Inputs support up to six fractional
second digits; finer precision is rejected before parsing. Omitted updates retain the deadline;
`due_at: null` clears it. Completion and reopening retain the saved deadline, and equivalent
offset spellings of the same instant do not create a new revision. Original creation IDs
and payloads remain authoritative when retrying uncertain requests, including older tasks
created without deadline fields. Profile discussion topics do not support deadlines.

`GET /api/action-items?due_within_hours=24` and `action_item_list(due_within_hours=24)`
select past deadlines and deadlines within the next 24 hours, excluding undated tasks.
The adjustable window accepts integers from 1 through 168 hours. Status, project, tags,
and pagination still apply: Open is the default; Completed/All deliberately include
matching historical deadlines. Count and rows share one transaction-stable database clock.
The additive deadline migration preserves existing rows and receipts; downgrading removes
only the deadline field. Deploy this backend before clients send the new deadline filters.

Task editors accept a local **Due date and time**, show the selected time-zone offset,
and offer **Clear deadline**. Storage remains UTC; lists and task details show local time.
Unchanged saved deadlines retain their exact precision. A nonexistent local time during
a spring clock change is rejected; a newly entered repeated fall-back time uses the earlier
occurrence shown in the offset preview. Existing later occurrences remain unchanged.
Enable **Deadline window** to adjust the upcoming hours with the slider or number field;
past deadlines remain included, and the independent status/project/tag filters still apply.

Deploy reviewed action-items migrations with the normal production command
`./db.sh production --confirm-database <database-name>`, then restart the updated
dashboard. Startup registers the MCP connection without replacing customized settings.
Use the existing **Sync** action and reconnect agent clients to discover the tools.
No new API key or scheduled job is required.

## Profile discussion topics

Open a profile's **Discussion topics** tab to prepare an agenda for that person. Add a
title, Markdown notes and optional tags; prioritize open topics with the drag handle,
then complete or reopen them. Open, Completed and All views keep the running agenda and
its history together. Search and tag filters apply before pagination. Reordering is
available in the unfiltered Open/manual view and preserves topics on other pages.

Each person has a separate priority queue. Discussion topics use the same item lifecycle
as Action Items, while the global task list remains its own queue. Topic edits use item
revisions and do not start persona analysis. Profile merges append the source's open
topics after the destination's topics and retain completed history, IDs and creation
receipts. Old profile aliases resolve to the surviving owner; deleted profiles' topics
are unavailable.

Agents use `/mcp/profiles/`: `profile_list` and `profile_get` find the intended person,
then `profile_topic_list`, `profile_topic_get`, `profile_topic_create`,
`profile_topic_update`, `profile_topic_delete` and `profile_topic_move` manage the agenda.
Every topic operation requires `profile_id`. List/get responses return the canonical
owner. Reads return current revisions; writes require `expected_revision`, and status
changes explicitly select `open` or `completed`. Creation accepts a UUID `request_id`:
retry the same UUID and original input after an uncertain response. Deleted UUIDs remain
reserved. Moves require exactly one open neighbor in the same person's queue.

Apply migration `d4a7e2c9f6b1` using the normal reviewed database upgrade command, then
restart every app instance with the updated code before creating discussion topics.
Older app versions use unscoped task queries and cannot safely share profile-owned rows.
Use **Sync** and reconnect agents to discover the new Profiles
MCP connection. No new API key or scheduled job is needed. The migration preserves
existing task IDs, priorities, revisions and request payloads. Downgrade refuses while
profile-owned rows exist, preventing accidental loss of topic ownership.

## Memory

Vector memory with time-weighted retrieval, served as MCP tools on the dashboard endpoint.
Meeting-generated memories join this same reusable store and remain available to other agents.

Pinecone browsing uses native cursor pages in memory-ID order. Each page makes one ID-list
request and fetches only those IDs; it requires no catalog initialization, import or backfill.
**Previous**, **Next** and **Rows per page** navigate visited pages without calculating a global
total or walking to an offset. Native browsing has no global date order or repository/tag/meeting
filters; use semantic search for those filters. Other backends retain offset pagination,
date sorting, filters and totals. Memory refreshes after user changes and through **Refresh**,
without automatic polling. Agent semantic searches return at most 50 candidates; Pinecone
`memory_list` returns an unfiltered first ID page of at most 50, rather than the newest memories.
The configured Pinecone index must already exist and be ready: reads and backend initialization
only perform bounded discovery, never create an index or poll for readiness. Provision missing
indexes explicitly before using the application.

Catalog maintenance is optional and is never required for ordinary browsing or searching.
The explicitly invoked improve job can use a ready catalog for exhaustive lookback; otherwise
it uses a separate bulk reader with finite record, request and deadline budgets. That job fails
on application-write drift or unresolved writes, and cannot promise a provider transaction
snapshot or detect external console mutations. Ordinary pages and searches never invoke it.

Catalog initialization is a separate, explicitly authorized maintenance operation. Stop old
application workers, initializer processes and external Pinecone writers before confirming
quiescence; new application metadata writes are blocked while initialization is building.
The migration creates empty catalog tables and does not read Pinecone. The explicit command
requires the configured index and namespace, an exact approved count, positive record/request
budgets and a deadline. For the application's default namespace, use `__default__`.

```sh
python -m scripts.memory_catalog initialize \
  --confirm-index agent-smith-memories --confirm-namespace __default__ \
  --confirm-quiescent-writers --expected-count 10001 \
  --max-records 10001 --max-requests 203 --deadline-seconds 300 --dry-run
```

The numbers above describe a synthetic 10,001-record example, not the current production
index. Choose and review the actual source, count and budgets before running maintenance.
`--dry-run` validates configuration without database or provider I/O; removing it performs
the import. Discovery, each ID page and every fetch count against the request budget, with
no automatic provider retries. Each fetch contains at most 100 IDs. The deadline is checked
between stages and bounds provider timeouts; SQL statements have a separate five-second
timeout and one-second lock timeout, so finalization or cleanup can finish after the provider
deadline. Progress reports contain only source, stage, counts and safe error categories.
No embeddings, language models, memory content writes or historical meeting processing run.

An acknowledged app metadata write updates the catalog before it completes. An uncertain
write leaves a durable pending operation and makes all listings for that source unavailable;
pending operations never expire automatically. After stopping the original writer and all
other possibly in-flight writers and allowing provider writes to become visible, explicitly
repair only the known IDs:

If a failed add never returned its generated ID, discover pending IDs from PostgreSQL only,
using the configured source key and bounded pages; increase `OFFSET` by 50 for the next page:

```sql
SELECT id, phase, started_at, count(*) OVER () AS total
FROM memory_catalog_pending
WHERE source_key = '["pinecone","agent-smith-memories",""]'
ORDER BY started_at, id
LIMIT 50 OFFSET 0;
```

```sh
python -m scripts.memory_catalog repair \
  --confirm-index agent-smith-memories --confirm-namespace __default__ \
  --confirm-quiescent-writers --id 00000000-0000-0000-0000-000000000001 \
  --max-records 1 --max-requests 2 --deadline-seconds 30
```

Repair fetches only those IDs and reconciles their current presence or absence; it never
lists or searches the index. An already acknowledged pending operation finalizes using SQL
only. A failed repair remains pending. Successful repair of selected IDs does not clear
other pending operations. A process killed during initialization leaves `BUILDING` unavailable;
after verifying the initializer and writers have stopped, release that gate explicitly:

```sh
python -m scripts.memory_catalog abort-build \
  --confirm-index agent-smith-memories --confirm-namespace __default__ \
  --confirm-quiescent-writers --confirm-initializer-stopped
```

Abort performs SQL only, marks the incomplete build failed and does not publish staged rows.
Initialization can then be retried explicitly with reviewed budgets. Direct external metadata
writes are unsupported while the catalog is in use; application writers must use the catalog
mutation boundary. Known external changes can use explicit known-ID repair even without an
existing pending operation; unknown changes require a reviewed explicit reinitialization.

New memory writes keep at most 250 Unicode whitespace-separated words, preserving the original
text through the last retained word. Shorter text stays unchanged. The shared policy in
`services/memory/content.py` runs before embedding and storage for additions, publications,
and edits through MCP, HTTP, and the CLI. Editing an older long memory, including only its
tags or scope, caps its body while preserving its ID and creation time.

New meeting publications reserve room for the complete source and evidence footer within
those 250 words. Exact evidence quotes remain unchanged in meeting artifacts. Existing
records are not rewritten on reads or by a bulk migration; historical frozen publication
envelopes and receipts remain immutable, and exact existing legacy replays do not rewrite records.

The meeting generation prompt is in `services/meetings/analysis.py`; the owned Claude capture
prompt is `docs/examples/claude_memories.metadata.json`. To update a managed skill through
the harness UI, open **Skills → memory → Edit**, add this guidance to its **Store** section,
then **Save** and **Sync** when ready to distribute it to assigned agents:

> Write concise, self-contained memories of at most 250 whitespace-separated words.
> Keep supported identifiers, project scope, decisions and rationale; rewrite oversized drafts
> before saving. Never pad short memories. Storage keeps the first 250 words of oversized
> records. Preserve source documents, exact evidence and other agent inputs in full.

For Claude capture, open **Hooks → claude_memories** and update the metadata's
`hooks[].prompt` using the reviewed artifact before saving and syncing. Repository changes
do not update live skills, hooks, or generated client settings automatically.

On **Memory**, enable **Meetings only** during semantic search to filter by meeting provenance
without changing the records' tags or creating another store. Offset backends also support this
filter while browsing. Search accepts `meeting_only=true`;
returned records include `from_meeting`, `source_type` and `source_id` when known.
New meeting memories carry useful topic tags such as `product`, `paralign` and `security`.
Meeting origin is separate from tags. Legacy origin tags are hidden on reads without
rewriting old memories or rerunning their meetings. Agents can use `tags` and
`meeting_only` on MCP `memory_search` (and `memory_list` with an offset backend), for example
`memory_search(query="MFA follow-up", tags=["security"], meeting_only=True)`.
Defaults to LanceDB (local, stored in `memory_store/`). The supported backends are
`lancedb`, `pinecone`, and `pgvector`. The pgvector backend uses the existing
`DATABASE_URL` database and the Alembic-managed `memories` table:

```env
MEMORY_BACKEND=pgvector
MEMORY_EMBEDDING_MODEL=all-MiniLM-L6-v2
MEMORY_EMBEDDING_DIMENSION=384
MEMORY_EMBEDDING_DEVICE=cpu
```

Embedding initialization and encoding are serialized. CPU is the default to avoid
concurrent native MPS model/device initialization on macOS. An explicit
`MEMORY_EMBEDDING_DEVICE` overrides it without changing the stored model or dimensions.

The model and dimension form one storage contract. Changing either requires a schema and
data migration; startup fails if stored rows use a different model or the database column
has a different dimension. pgvector retrieval uses exact cosine distance, so no approximate
index needs to be trained before cutover. Keep `MEMORY_BACKEND=pinecone` during the data
migration and change the production backend only after reconciliation passes.

## Planning Docs

Saved **Plans** (`/plans`) are available to agents through the existing `/mcp/plans/`
connection. Use `search(query="immutable snapshot", project="agent-smith", limit=10)`
to find relevant plans, then `get(plan_id=<result id>)` to read a complete document.

Search matches every whitespace-separated keyword in the title or Markdown body,
ignoring case. It is literal keyword search: `%`, `_`, and backslash are ordinary
characters. Queries allow 1–500 characters after trimming and at most ten keywords.
The optional `project` filter matches its exact, case-sensitive name; `status` accepts
`draft` or `final`, with both included when omitted.

Results contain IDs, titles, project/status, timestamps, and matching excerpts of at
most 600 characters. They are ordered by latest update, then ID, newest first. Use
`next_offset` to continue when `has_more` is true. Pages allow 1–20 results and offsets
through 10,000; if `pagination_capped` is true, narrow the query or project. Each page
reads current saved data, so edits between requests can shift results.

The existing `get(query=...)` and dashboard search retain their title-only behavior.
Restart the updated dashboard and reconnect agents to refresh tool discovery on the
existing Plans connection. This change needs no migration, model call, or new service.

## Background Jobs

Shell commands and LangGraph workflows run on a fixed interval, managed via the dashboard
(the **Jobs** tab) or MCP tools. Each job stores a `schedule_config` interval (e.g.
`{"minutes": 5}`) and exactly one of `input_params.command` or
`input_params.graph_type` with `graph_inputs`. Like harness items, jobs carry
**deployment configs** (`job_configs`) scoping them by device (`DEVICE_NAME`) and repo with
additive (include) / subtractive (exclude) rules — a job only runs on a device its configs
select.

Configure the allowed devices on each job in **Jobs → job → Device permissions**.
Device names match `DEVICE_NAME` in each computer's ignored `.env` exactly;
there is no fixed device catalog or automatic hostname selection. Give every
computer a distinct name, for example `DEVICE_NAME=laptop` and `DEVICE_NAME=desktop`.
The job page shows the dashboard computer's current name and whether its rules
allow automatic runs there. Computers that share the default `my-space` name
cannot be distinguished by a device list.

New jobs default to **This device**. Choose **Selected devices** and enter one
name per line to create an allowed-device array, or choose **All devices**
explicitly. An empty selected list allows no automatic runs. The same
`device_scope` and `allowed_devices` inputs are available through REST and
`job_create`; the array becomes the job's existing device configurations in one
transaction, with no extra permission store.

Existing jobs keep their current rules until you change them. To restrict an
existing **All devices** rule, use **Edit device** to replace `*` with one exact
name, then **Add device** for additional names. You can enable, disable, edit or
remove individual rules without deleting a job or its execution history.
Repository and exclusion rules are preserved. Disabling an include rule removes
that permission; disabling an exclusion removes that restriction. Automatic
starts recheck the current rules before recording an execution, so a stale
scheduler poll cannot bypass a completed permission change; a run admitted before
the change may finish normally.

A pure-asyncio scheduler runs inside the dashboard process (started in the app lifespan): it
polls for due jobs, executes commands in subprocesses or graphs in-process with a timeout,
and records every run in `job_executions` (status, timing, output/error, exit code). Executions left
`running` when the app stops are reconciled to `interrupted` on the next startup. Trigger an
immediate run with **Run Now** (or the `job_run_now` MCP tool), which ignores the schedule
and scoping.

Use **Pause automatic runs** on an individual job in the Jobs list or detail view to
pause only that job across devices. Its interval, device configurations, execution history,
and other jobs are preserved. **Run Now** still works and does not resume scheduling;
an execution already in progress finishes normally. **Resume automatic runs** restores
normal scheduling, including eligible work queued while paused.

The pause is stored separately as `background_jobs.schedule_enabled`. Paused jobs do not
wake automatically for meeting/persona requests either; those requests can still be
processed with **Run Now**. Apply the additive migration with
`./db.sh production --confirm-database <production-database-name>` and restart every
scheduler instance with the updated code before relying on the pause control. Existing
jobs default to automatic runs enabled.

Tune `JOB_POLL_INTERVAL`, `JOB_DEFAULT_TIMEOUT`, and `JOB_MAX_OUTPUT_BYTES` in `.env`.
Restart the dashboard after changing `DEVICE_NAME`; saved job permissions take
effect without restarting. Pinecone usage collection is a separate startup
worker controlled by `PINECONE_COSTS_ENABLED` in each device's `.env`.

## Meeting Context

The `meeting_ingest` graph imports meeting summaries, selected metadata and complete transcript
snapshots into PostgreSQL. It uses a configured provider factory; Granola is the first adapter.
After capture, a tool-calling agent generates reusable memories from the saved Granola
summary. Automatic participant inference is disabled. The separate `persona` graph
reads saved transcripts and develops cumulative Profiles. Each workflow has its own job,
lease and retry state; failure in one does not block the other. Neither graph creates tickets.

Set source configuration and the real API key only in the gitignored `.env`:

```env
MEETING_SOURCES_JSON={"granola":{"provider":"granola","account_key":"personal","api_key_env":"GRANOLA_API_KEY","project":null,"provider_options":{}}}
GRANOLA_API_KEY=your-granola-api-key
```

Each key in `MEETING_SOURCES_JSON` is a connection label, not a meeting category.
Configure every account/provider connection there. The default graph inputs `{}` import
all configured connections; adding another connection does not require another job.

Leave `provider_options` empty to list everything accessible to the key. Granola also supports
`folder_id`, `space_id`, and `page_size` (1-30). Access follows the [Granola key scopes](https://docs.granola.ai/help-center/sharing/integrations/granola-api):
personal access covers notes the key owner can read; workspace keys cover public notes and
API-enabled spaces, and cannot read unshared private notes or folders. Summary imports exclude
private note text, attachments and arbitrary provider fields. Transcript snapshots are captured
separately using the same configured connection and its existing permissions.

Keep `account_key` stable when rotating credentials; use a new `account_key` for a different account.
Adding another provider requires an adapter and factory registration, then a configuration
change. Folder/project configuration changes reset the connection's incremental checkpoint
while retaining prior stored context. Provider/account switches retain their independent records.

Probe the real API, then verify the graph, persistence, and MCP reader in an owned disposable
database. These commands load only meeting settings/credentials from `.env` and
never use its database target. Native PostgreSQL/pgvector and `POSTGRES_BIN` follow the test
prerequisites below. Output contains counts and verification flags, without meeting content.

```sh
.venv/bin/python -m scripts.meetings probe --source granola
.venv/bin/python -m scripts.meetings verify-live --source granola --isolated-db --stage scan
.venv/bin/python -m scripts.meetings verify-live --source granola --isolated-db --stage context
.venv/bin/python -m scripts.meetings verify-live --source granola --isolated-db --stage transcript
```

After deploying the reviewed change, apply its migration through the existing confirmation
flow and restart the dashboard with the updated code:

Stop meeting runners on other devices before upgrading, and update every runner before
resuming the shared jobs. Migration `f8a0b1c2d3e4` adds independent persona leases, editable
profile context, directed relationships and meeting vocabulary. Migration `9d2f6a8c1b40`
adds field-level metadata provenance and protects existing human metadata. Migration
`c7a8e9f0b1d2` adds meeting labels, protected assessment sections, resumable assessment work
and profile history. Existing notes remain human-controlled; saved evidence becomes eligible
for assessment by the persona job. These migrations preserve completed persona receipts;
existing relationship links are backfilled without model calls.
Migration `7f2a9c6d8e10` adds resumable statement attribution. Completed memory contexts are
marked legacy instead of automatically being processed again; partial memory receipts are preserved.
Migration `8a3b0d7e9f21` keeps relationship analysis ownership and its publication evidence on
each directed relationship. It preserves existing notes and performs no model work.
Migration `a2c5e8f1b4d7` adds manual analysis receipts and stage controls. It preserves completed
work and does not queue any historical meetings or make model calls.

```sh
./db.sh production --confirm-database <production-database-name>
```

Create **two jobs** through **Jobs → New Job**, selecting **Graph** as the job type:

| Name | Graph preset | Graph inputs | Run every | Timeout | Run on |
| --- | --- | --- | --- | --- | --- |
| Meetings | `meeting_ingest` | `{}` | 15 minutes | 600 seconds | This device |
| Personas | `persona` | `{}` | 15 minutes | 600 seconds | This device |

Existing installations with a meeting job must add the persona job separately; jobs are
not created automatically. Both graph presets default to a 600-second timeout and this device;
use Selected devices to allow additional DEVICE_NAME values.
Each running Agent Smith instance imports its configured connections into the shared database. Stable provider/account
identities, per-account claims and upserts prevent duplicate records when devices overlap.
Existing deployment configs remain visible in job details. Use **Run Now** for an immediate
import and **Executions** to inspect execution status. The dashboard must stay running
for periodic imports. Startup does not create meeting jobs or upgrade production schemas.
Source progress is also available through `meeting_sync_status` on `/mcp/meetings/`.
For one meeting, `meeting_processing_status(summary_id)` reports import provenance,
stage status, attempts and recent Action Item diagnostics without transcript text or prompts.
The diagnostics link job/execution IDs, device, source revision/hash, context size,
candidate count and publication outcome. **Jobs → Executions** retains each attempt's
receipt; structured `work_decision` events also appear in the normal INFO logs.

Open **Meetings** in the sidebar (`/meetings`) to browse and search saved summaries from all
connections. Select a meeting to read its summary, transcript, connection/provider details,
timestamps, revision and source link. Meeting context is shared across devices and is separate
from the generated memories shown on the Memory page.

Meeting details use **Overview**, **Transcript**, **Memories** and **Profiles** tabs.
The compact header keeps transcript, memory and profile status visible in every tab;
expand **Processing details** for progress, failures and retries. Only the active tab loads
its detailed records. Existing meeting and statement links open the corresponding tab,
including a single bounded transcript page for a later statement. Participant and label
drafts survive tab changes; manual analysis receipt links continue to show the same request.

Transcript capture starts when a meeting is first stored after this feature is enabled. This
includes older meetings from a newly connected account that have not already been imported.
Previously stored meetings, summary edits and repeated imports do not start another capture;
there is no automatic historical backfill. Unfinished captures retain their progress for a
later scheduled run. Keep the same all-connections, all-devices job and existing API key.

Meeting details show transcript capture status and safe failure information. A complete
snapshot is shown only after every provider page has been captured and validated. Pending,
unavailable, unsupported and failed captures remain distinct from an empty transcript; a
summary is never presented as a transcript. Anonymous or uncertain speakers stay unidentified.

Newly imported meetings also produce memories through a tool-calling agent after their complete
transcript is ready. The agent searches existing memories, reads the frozen Granola summary and
stages results backed by exact summary quotations before publication. Large summaries are
processed in complete windows without truncation. Meeting details show the generated content,
exact evidence quotes, processing status and retry action; the same records are available on
**Memory**. Previously imported meetings can be queued explicitly with **Process meeting**
on their detail page. Automatic continuations retain the frozen summary and completed windows.
**Retry memories** starts again at the beginning using only the current saved Granola summary.
Existing memories and publication receipts are preserved. Memory generation has no transcript
fallback. Transcript capture remains a prerequisite in this version and continues to supply
the separate persona workflow.

The memory agent prioritizes important information, material decisions, risks, blockers and
explicit action items. A commitment includes the task, owner, due phrase and dependencies
when supported by the summary; missing owners or deadlines are never invented.

The `propose_action_items` node also compares new meeting summaries with saved Action Items,
including completed tasks, and previous proposals. Open **Proposed action items** from Action Items or Workspace
to review **New** and **Update** suggestions on the dedicated Action Item review pages, their meeting quotations, and the
before/after values. **Approve** applies the reviewed change; **Reject** leaves tasks unchanged.
Suggestions stay outside the task queue until approval. No owner setup is required.

Action Item proposals have independent review records in `action_item_proposals`, with their
own `/api/action-item-proposals` endpoints and `/action-items/proposals` screens. Harness
and job improvement proposals remain in their separate Operations review queue.

Red badges beside **Proposed action items** and Operations **Proposals** show pending
review counts. They disappear at zero; opening a page does not clear proposals.
Counts refresh after reviews and every 15 seconds while the app is visible.
Navigation and review pages share these aggregate reads; proposal content and decisions
continue to use their separate Action Item and harness APIs.

Before upgrading to the independent review schema, stop all application instances that can
generate or decide proposals, then apply the migration through the confirmed database workflow
and start the updated application. Active generation leases must expire before migration.
Existing proposal IDs, frozen evidence, decisions, dismissal receipts and generation checkpoints
are preserved. Once independent proposal IDs overlap, rollback requires a pre-upgrade backup;
`alembic downgrade` refuses that collision before changing any data.

This analysis has its own progress and retries, independent of transcript capture or successful
memory generation. Only meetings first imported after the migration qualify automatically;
historical meetings require **Propose action items** on their Overview tab. A running Meetings
graph job must cover that connection. Each newly imported meeting is enrolled once; missing
historical runs are never recovered automatically. Summary changes refresh only an unfinished
pending run, and completed runs require an explicit request before running again.
Recent capacity failures have one guarded recovery cycle: the next scheduled run requeues
an unchanged, unclaimed `ActionItemContextTooLarge` failure only when its complete supported-field
context now fits. Recovery uses the existing `MEETING_AUTH_RECOVERY_HOURS` window (48 hours
by default, zero disables recovery), measured from the meeting date or first import when
the provider supplies no date. It scans at most 20 eligible failures per run, grants at most
three new failed attempts once per recovery policy, and preserves earlier failure metadata.
It never reopens completed analyses, replays saved candidates, or changes approved tasks.
Other failures require an explicit retry. Recent exhausted failures appear in execution
results and mark the job failed even when source import succeeds.
Unchanged imports do not repeat model calls, and `digest=false` skips proposal analysis.

The duplicate filter compares every saved Action Item, including completed work, and requires
an explicit comparison verdict before publication. Prerequisites, follow-ups and other substeps
of an existing tracked outcome do not become separate tasks; meaningful changes target the
existing item. Comparison windows bound both request size and the number of explicit verdicts.

Approval checks the saved source and task revisions, including changes made while a proposal
waited for review. Changed or deleted inputs require a fresh proposal; task reprioritization
also changes its revision. Rejected changes stay dismissed across meetings and retries.
Deleting an approved proposal's history preserves the task. Ambiguous task matches are omitted
with a reason, and unclear deadline wording is retained without inventing a timestamp.

Each stage attempt has a 150-second budget and at most three failed attempts, with delays starting
at 60 seconds and increasing fivefold with 20% jitter; terminal failures can be retried from the
meeting. Saved candidates and publication checkpoints survive continuation or process restart.
Generation supplies supported task fields rather than database bookkeeping, retaining completed
tasks and full descriptions whenever the complete input fits its 120,000-character budget.
Larger inventories use a bounded catalog with read-only search and full-detail lookups; updates
require reading their complete target first. Lookup responses share a cumulative budget, and
the existing three-model/four-tool-call limits remain. The separate duplicate filter still
compares the full task and proposal corpus in bounded windows. Summaries over 60,000 characters
or individually oversized tasks fail visibly rather than silently truncating evidence.
`MEETING_ACTION_ITEMS_MODEL_*` settings select the model using
the existing graph model configuration; its default preset is Kimi K3.

Meetings have their own purpose and subject labels, such as `product`, `security`, `paralign`,
`roadmapping`, `growth` and `operations`. New memory extraction proposes these labels in its
existing agent call. On a saved meeting, edit labels directly or use **Suggest labels** to
classify its saved title and summary, review the suggestion, and save it. This does not fetch
or replay a transcript. Human labels, including an explicit clear, take precedence.
Memories inherit these labels as separate meeting context, so older memories become easier
to find without rewriting their content, publication receipts or embeddings. Own memory tags
remain independently editable. Tag filters match both sets. Semantic searches retain their
existing bounded candidate set; a tag filter does not perform an exhaustive vector-store scan.

The independent persona job reads complete saved transcripts directly from PostgreSQL; it
does not need a Granola connection or successful memory generation. Previously published
memories provide optional context. Open **Profiles** in the sidebar to browse people across
meetings. Each profile has four addressable tabs: **Overview**, **Assessment**, **Relationships**
and **Evidence**.
Overview combines its summary and metadata; optional metadata remains visible as **Not set**
when empty. Assessment contains motivations, strengths, development areas and working style.
Relationships has one card per person, titled with their name and linked to their profile
when available. One analysis and its edit controls belong inside that card.
Evidence has All, Observed, Self-reported and Hypotheses tabs, plus automatically applied
search, category, confidence, review-status and sort filters. Its compact list loads 20 matching
observations per page; open an observation for exact quotations and correction/rejection controls.
Relationship evidence links can filter the list to the related person. Source visibility and all
filters apply before counting and pagination. Overview and Assessment use compact
responses that exclude cumulative observations and historical snapshots. Current proof
validation still reads saved claims internally. Meeting profile cards link to the same records.
Profile retries preserve completed memories.
On **Profiles**, **Run personas** invokes the configured persona job through the same path
as **Run Now** in Jobs. The header action shows compact execution feedback and links to
missing job setup when needed. A run uses saved, unreviewed transcripts and preserves checkpoints;
memory indexing is not a prerequisite. The same job updates assessments when their saved
evidence changes. A profile's build action uses its existing saved evidence without reading
transcripts again. Transcript capture still belongs to the Meetings job.

To recover missed context for a person, open their profile and choose **Review past meetings**,
even if the profile has no saved observations. **Related meetings** finds saved participant,
speaker, name, nickname and email matches; **All saved meetings** lets you search more broadly.
Attendee matches help discovery but do not identify who said a statement. Use **Assign
transcript speakers** when the person's statements are not mapped yet, then return to review.

Select up to ten completed meetings and review the exact selection before confirming.
Profile reviews update only the selected person. From a meeting, **Reanalyze completed...**
offers Profiles, Memories, or both; adding memories from a profile also analyzes the whole
selected meetings. Memory reviews keep existing memories and publication receipts, adding
new information. New memory passes use saved Granola summaries; profile passes use saved
transcripts. These actions use the existing eligible Personas and
Meetings jobs; they do not fetch transcripts, change job configuration, or create another job.
The confirmation explains normal model costs. Progress links to the jobs and survives reload
through the analysis request URL. An uncertain submission retries the same frozen request.

Retrying unfinished memory analysis starts from the beginning using the saved Granola summary,
while keeping existing memories and publication receipts. Profile-only **Resume unfinished**
retains its analysis checkpoint. Reanalyzing completed work requires a new explicit confirmation;
scheduled jobs never reopen it automatically.
Changes to the saved source or speaker assignments invalidate a queued manual review before
another agent call. A profile review can be confirmed again against the corrected context.
If a memory review's source changes while publication is unacknowledged, it remains blocked,
preserving its staged IDs and receipts. Fully acknowledged work can be confirmed again;
unpublished or uncertain memories are never silently discarded or republished.

Profiles accumulate evidence as new meetings are digested. The profile list shows the number
of available source meetings and when each profile was last updated. The list and detail pages
refresh automatically; background updates preserve an open correction draft. Deleted profiles
stay hidden, and claims from unavailable meetings do not contribute to the visible counts.

Search profiles by name or linked email, filter by tags or stars, and choose a name or date
sort. The default puts starred people first, with both starred and unstarred groups independently
alphabetized A–Z. Use **New profile** to add a person directly, with a name and optional email. Name-only
profiles are manual identities; link an email or assign the profile to a meeting speaker to
connect later evidence. **Edit profile** changes the name, tags and star without changing the
person's identity or saved evidence. Tags and stars survive later meeting updates. The detail page
lets you merge two profiles into one person. Both identities remain linked to the surviving
profile, including in future meetings and historical meeting links. You can also link another
email explicitly. Merging preserves evidence and human corrections; conflicting histories
cause the merge to fail instead of silently choosing one.

Optional human context includes nicknames, company, job role, start date, supervisor and other
metadata, plus editable assessment sections. Nicknames are searchable
labels, not proof of identity. Human notes and claim corrections remain authoritative during
later analysis. Relationships have editable labels and one analysis field per person card:
the agent and human editor update that same text. Editing or explicitly clearing an analysis protects it; **Allow
automatic updates** releases that protection. Editing only a label preserves analysis ownership.
Allowing automatic updates keeps the current text until an agent publishes its replacement.
Earlier human-written or deliberately cleared combined relationship notes stay protected;
**Allow automatic relationship updates** explicitly releases that legacy protection.
Neither gender nor marital status is inferred from names or voice.
The persona agent fills missing metadata from explicit statements with transcript evidence.
Existing values stay intact; conflicting information can be recorded as claims for review.
Editing or clearing a field protects that field from automatic fills. Generated metadata is
hidden if its source transcript becomes unavailable or its attribution changes.

Agent changes apply automatically. **History** records changes to assessments, metadata and
evidence, with before/after comparisons; it is not an approval queue. Existing profiles can
build their initial assessment from already saved observations. Unchanged evidence is skipped
before a model call, and cosmetic tag/star edits do not trigger synthesis. Subjective sections
need multiple supporting claims; otherwise the section reports insufficient evidence.
Generated assessments describe high-level working patterns and development opportunities;
event narratives, direct quotes and citations belong in Evidence. Refresh an existing assessment
to apply this writing style to its saved observations without replaying a transcript.
That refresh also creates individual relationship analyses from saved observations. Earlier
combined relationship text remains available in History and is not split by guessing names.
Synthesis validates each relationship against evidence about its canonical target. A profile
assessment accepts up to 30 editable outgoing relationships within its existing context/time
budget; an excessive context fails explicitly before a model call.
Editing or clearing a section makes it human-controlled until you explicitly allow automatic
updates again. Generated sections and history respect withdrawn or corrected source evidence.
Historical generated text may also be hidden when its original participant attribution version
changes; the raw audit is retained, and the UI explains that restriction. Unaffected current
assessments and evidence survive roster-only edits without additional model calls.

The agent can discover canonical profile names through a bounded directory and paginated
lookup, then read a selected profile's current details. A directory match never attributes an
anonymous speaker or silently merges people. When merging manually, the profile selected as
the target survives; the source identity redirects to it in future meetings.

Automatic matching across meetings uses a reliable email identity: an explicit speaker
email or an unambiguous match between a named speaker and the meeting's named attendee roster.
Names without an email and anonymous speaker labels remain meeting-scoped unless you explicitly
assign them to an existing profile. A shared microphone
without a distinguishable speaker does not create a person; silent attendees are not profiled.
No names or email aliases are guessed.

The meeting graph does not infer participant identities. Manual assignments, explicit provider
identities and previously committed attribution overlays remain available; anonymous statements
stay unidentified. Human statement assignments take priority over channel assignments, provider
identities and historical generated identities. Raw transcript text and provider labels are unchanged.

In a meeting's **Transcript** tab, use **Participants** to add a name and email or choose an existing profile.
Once a transcript is available, select its speaker to explicitly attribute that speaker's
words. Participant additions are stored separately from provider metadata and survive syncs.
Changed speaker assignments retire the affected earlier profile claims
from the current view while retaining their evidence and correction history. Participant
changes wait for capture or persona extraction to finish. Transcript pages retain the raw speaker and show
the effective confirmed identity, linking only to existing canonical profiles. Assignments
can update unfinished persona work; completed reviews and memories remain complete.
Known profiles and their verified email aliases appear once with their exact statement and
channel assignments underneath. **Remove assignment** removes only that selected assignment;
provider attendance and other assignments are kept. Unlinked names remain distinct until an
identity is selected. **Audio channels** can contain more than one person.
Use **Assign this statement** on a transcript row for a specific utterance, rather than assigning
every voice in an anonymous channel to one person. Participant edits remain available during
unrelated memory generation; active capture or persona extraction shows its specific lock reason.
**Add participant** offers an existing profile
or a name and optional email. Statement assignment uses the same editor for just the selected quote.
The meeting's **Profiles** tab lists already-linked profiles even while persona analysis is
queued or interrupted. Its analysis status separately shows saved progress and the last timeout;
staged observations do not become new published profiles until the analysis finishes.

**Process meeting** explicitly enrolls an older saved meeting or retries its missing stages.
With compatible jobs running, explicit requests resume on the scheduler's next configured
poll, including across bounded runs, rather than waiting for each 15-minute interval. Retry
backoff still applies. A memory request targets the Meetings workflow; a profile request
targets the Personas workflow. **Process meeting** requests each unfinished workflow.
Completed meetings and historical request timestamps do not create new work on upgrade.
Explicit requests remain queued while their job is paused; unpausing allows valid queued work
to run. No job is enabled or unpaused by requesting work.
The processing card shows source sections analyzed, staged candidates,
saved outputs and next eligible attempt. Publication starts after all memory windows finish;
saved candidates are not yet published memories. This action does not create a job or restore
a deliberately deleted transcript. Previously imported meetings are not enrolled automatically in bulk.
Repeated processing, profile/nickname edits and vocabulary changes do not reopen completed
reviews or regenerate completed frozen memories.

On **Meetings**, select the **Vocabulary** tab to define terms and abbreviations. New memory analysis selects a
bounded matching glossary and saves it before its first model call. Automatic continuations
reuse that glossary; an explicit memory Retry selects it again for the new summary pass.
Editing vocabulary does not alter transcripts or replay earlier meetings.

Use **Correct** or **Reject** on a profile claim to retain a human override with a reason.
Later analysis reads those overrides. Revision checks prevent a background analysis from
overwriting a concurrent edit; it rebuilds only its unfinished profile candidate. **Delete
profile** removes its claims and leaves an identity tombstone so later meetings cannot recreate
it automatically. Source-unavailable claims are hidden in the reader; human overrides remain
constraints for later analysis. Generated meeting-memory cards preserve the original output;
edits/deletions on Memory manage the published record separately.

The model roles `meeting_memory` and `persona` use the existing factory, defaulting to
`KIMI_K3` with curator settings as fallback. Configure them independently with
`MEETING_MEMORY_MODEL_*` and `PERSONA_MODEL_*`. `PERSONA_CONTEXT_PROVIDER=meetings` selects
the saved-meeting context adapter; Slack context is not implemented. Persona's optional
`source` input filters transcript extraction by stored connection name, not live API credentials.
Assessment refreshes use the profile's saved evidence across connections. Use `profile_id`
to target one saved profile without transcript extraction. Choose either `profile_id` or `source`.

The removed participant-inference stage makes no model calls. Legacy
`MEETING_SPEAKER_MODEL_*` settings are unused by the meeting graph.

Each graph handles one pending context within a 540-second work budget. Agent stages retain
their 150-second budget. Model calls use the resolved role's `MODEL_REQUEST_TIMEOUT`, bounded
by the remaining stage time. Memory generation inherits its selected model preset's timeout
(120 seconds for Kimi); Persona retains its 45-second limit. Both use zero SDK retries.
A validated staging submission ends the agent without another model call;
rejected or ambiguous submissions can be corrected within the existing call limits.
Memory/persona jobs require
600 seconds for execution and cleanup; legacy shorter timeouts receive that minimum at runtime.
Successful checkpoints resume promptly for explicit requests. Zero-progress timeouts and
dependency failures use bounded retries/backoff and expose safe, distinct error categories.

Dirty or stale profile assessments retain their existing independent wake-up behavior. Such
a Personas run can still select pending meeting extraction before assessment; this request-routing
fix does not change that separate scheduling policy. Paused jobs do not run through either path.

To import immediately, use the graphs MCP tool:

```python
run_graph(type="meeting_ingest", inputs={})
run_graph(type="persona", inputs={})
# Synthesize one existing profile from its saved evidence only:
run_graph(type="persona", inputs={"profile_id": "<profile UUID>"})
```

The optional `source` input restricts an explicitly targeted run to one connection, for
example `{"source":"granola"}`. Omit it for all connections. Each all-connection run snapshots
the connection configuration and shares its bounded work budget fairly. It attempts the
remaining connections after a source failure, then reports a failed execution with safe
per-source diagnostics. Partial progress counts that cannot be determined are reported as
unknown, with known completed counts kept separately. Interrupted or deferred work resumes
on later scheduled runs; connections with no or older attempts get priority.
For an import/transcript-only run, pass `{"digest":false}`. The isolated `verify-live`
commands use this mode and do not call a model or publish memories.

The meetings MCP server provides `meeting_list`, `meeting_get`, `meeting_search`, and
`meeting_sync_status`. List/search filter by source, project, and timezone-aware meeting
dates; reads see committed imports immediately. Each summary has a stable UUID, source URL,
provider/account identity, local revision, source timestamps, and selected meeting metadata.

Each connection pulls notes updated since its last completed pull using Granola's
[`updated_after` filter](https://docs.granola.ai/api-reference/list-notes). The saved boundary
is the start of that pull, with a one-minute overlap; it advances only after all pages
complete. Continued pages and retries keep the same frozen boundary. Unchanged references
in the overlap do not fetch summaries, transcripts, or rerun completed agent work.

There is no automatic daily history sweep. New connections and connections upgraded without
a safe checkpoint need one metadata baseline; already stored, unchanged notes are skipped.
Only newly imported meetings are automatically enrolled for analysis. Completed memory and
profile stages stay completed; unfinished stages resume, and older meetings can still be
processed explicitly from their detail page.

Graph imports stop after a 60-second work budget and resume the saved page/item checkpoint next time.
A database claim prevents overlapping source imports; outcomes include `continued`,
`completed`, `completed_with_warnings`, and `skipped_busy`. Failed/interrupted runs preserve
committed progress; a scan unfinished after 24 hours reports degraded status.

Context is eventually consistent: changed notes appear after the provider makes them
available with a newer `updated_at`. Access/readiness changes without a timestamp update
cannot be detected by incremental polling. Three unresolved detail observations hide a previously stored summary; explicit
deletion tombstones hide it immediately. A successful later fetch restores availability.
Listing absence alone does not delete context. Existing content remains stored for diagnosis;
there is no automatic retention purge, full revision history, or replication of source ACLs.
When a source meeting becomes unavailable or is deleted, its transcript is hidden and
unfinished capture stops. Stored transcript data is retained rather than automatically purged.

## Chat Rooms

The **Chat** page provides a shared transcript for the User and already-open Claude,
Codex, or Gemini coding sessions. Create a room and use the single Copy button to
invite any existing session with the chat MCP tools configured. Use the dashboard
composer as the User. Agents participate through the `chat_read` and `chat_post`
MCP tools, preserving the repository context
and tools they already have.

Chat opens with the latest twenty messages, oldest first within the page. Numbered
pages browse older history with pinned totals, so new arrivals do not shift the page
you are reading. **Back to latest** returns to the newest page. New messages follow
while you are near the bottom with an empty composer; otherwise **New messages**
lets you reveal them. Sending also returns to the latest page.

Use the **Full screen** button in either feed to open it in a full-screen modal.
Use **Close** or Escape to return. The feed uses one scrolling surface, with no
height slider or drag resizing; drafts and active dictation stay intact.

For coding agents, `chat_read(room_id, after_message_id=0, wait_seconds=0, limit=20)`
returns at most twenty unseen messages, oldest first. Save `last_message_id` and
explicitly request another page with it as `after_message_id` while `has_more` is
true. Smaller limits are supported; values above twenty fail validation. Reading
never combines the entire room into one response. Closed rooms remain terminal
for the current invitation.

**Stop Agent Access** closes the room immediately to new messages and tells polling
agents to stop. **Reopen room** restores posting in the same room, keeping its
transcript and message history. Reopening itself does not launch agents or model
calls; invite agents that already stopped again when needed. Closing cannot cancel
an inference already in progress, so its reply may arrive after you reopen the room.

**AI participants** receive only the latest twenty messages plus the room topic
and context, with an explicit notice when earlier messages are omitted; the Chat
graph does not gather the entire transcript before calling a model. They are
additional LLM seats listed in `CHAT_MODEL_NAMES`. Each one
picks its own model with `CHAT_<NAME>_MODEL_PRESET` (e.g. `CHAT_KIMI_MODEL_PRESET=KIMI_K3`),
so participants can use different models and Bedrock endpoints; see the graph model
settings in `.env.default`. Mention one by
name in a User message — `@Kimi`, case-insensitive — and it posts one reply into the
room via the `chat` graph. Only User messages trigger mentions, so agents and AI
participants can never summon each other into a loop; agents can still summon one
deliberately with `run_graph("chat", {"room_id": N, "participant": "Kimi"})`. Each
participant name is also its stored message author, so pick names that don't collide
with `user`/`claude`/`codex`/`gemini`/`smith` (enforced at startup). The graphs MCP server
must be restarted to refresh the `run_graph` tool description after changing graphs.

## Voice input

Chat Rooms, News Feed, and Agent Smith use the same dictation controls. Press
**Dictate** and words appear directly in the editable message box. **Enter** sends
the visible text immediately and stops recording; **Shift+Enter** adds a newline.
The Send or Post update button is hidden while dictating. Stopping dictation
without pressing Enter keeps your draft and never sends it automatically.

Manual edits take ownership of the current phrase, so later speech corrections
cannot overwrite them; new recognized phrases append to the draft. Failed sends
keep your text for review and retry. News Feed handoffs still require a recipient,
and closed chat rooms cannot accept messages. Your browser controls microphone
permission and speech availability; typing remains available without speech support.

## Agent Smith assistant

**Agent Smith** stays in the bottom-right corner throughout the dashboard. Type a
request, or use the shared [dictation controls](#voice-input).
Closing the panel preserves the draft and conversation; **New chat** starts fresh.
The launcher disappears while the panel is open and returns when it closes.
Opening the panel or loading history does not call a model.

Pressing Enter stops recording and moves your text into the conversation immediately,
before the server replies. A sending indicator shows delivery progress; **Retry send**
reuses the same request ID after an unconfirmed delivery and preserves your next draft.
Answers render Markdown lists, links and code, with internal reasoning hidden.

The panel loads the latest 20 messages. **Older**, **Newer** and **Latest** browse
saved history without shifting an older page when a new reply arrives. Model context
automatically keeps recent exchanges within a bounded input budget; older messages
remain saved and accessible. Long conversations no longer require starting a new chat.
Action receipts and pending confirmations remain available when older context is omitted.
Before changing a saved task or accepting a proposal, Smith must read that exact item
in the current request; historical IDs and revisions do not authorize another change.
Recognized commentary artifacts in wrapper names are normalized narrowly, with both
the original and executable names retained in the saved tool exchange.

Smith can organize Action Items and Epics, review proposed Action Items, create or
close Chat Rooms, and update your harness through MCP tools. For example:
“Review my pending proposals and convert the approved ones into the Release Epic.”
The Action Items MCP now also exposes `action_item_proposal_list`,
`action_item_proposal_get`, `action_item_proposal_approve` and
`action_item_proposal_reject`; approval supports Epic placement, completion and
reviewed task edits. For example, `changes={"title":"Whiteboard the design with Riley",
"description":"Discuss the design together.","is_priority":true}` accepts the proposal
and applies those choices in one transaction. Omitted fields are preserved; explicit
null clears optional fields. The original proposal and evidence stay unchanged, and
the approval receipt records the owner's edits. Replaying the same approval returns
its original result; changing the edits, completion choice or Epic conflicts.
Chat MCP adds `chat_list`, `chat_create` and `chat_close` while retaining room history.

Ordinary native reads and Action Item/chat changes run directly. Destructive,
harness and external operations show their exact arguments for **Apply** or
**Cancel**. Enable **Confirm every change** for additional previews. Confirmation
expires after ten minutes and never starts another model reply automatically.
**Stop** cancels future work; completed changes remain, and uncertain outcomes
must be checked before retrying. Requests have bounded time and tool-call limits.
Failed changes show **Not applied** only when execution was prevented or the native
transaction confirms rollback. Their explanation appears above **Details** so Smith
can reread current state and correct a stale request. Transport errors, failed commits
and other unproven write outcomes remain **Outcome unconfirmed**, stop further tool
execution and never trigger a blind mutation retry. Applying a preview preserves
the actual receipt outcome rather than treating an uncertain operation as successful.
Successful tool actions refresh the current page automatically, preserving its
filters and drafts. Refresh waits until any page edit or pending write finishes.

**Model and tools** shows this device’s configured Bedrock model, profile and AWS
account. Smith defaults to the existing `GPT_OSS_20B` Bedrock preset with low
reasoning for interactive requests; other graphs retain `MODEL_PRESET`.
Set `ASSISTANT_MODEL_PRESET` and `ASSISTANT_MODEL_EXTRA_BODY` in `.env` to override
these choices, including model-specific reasoning options. For example, to use
the general Kimi preset instead:

```dotenv
ASSISTANT_MODEL_PRESET=KIMI_K3
ASSISTANT_MODEL_EXTRA_BODY={}
```

AWS authentication remains application-wide: Smith uses the same configured
profile or API key, account and region. No new credentials or environment file
is needed. The shipped fast preset uses the same Bedrock Runtime endpoint as Kimi.
AWS describes GPT-OSS20B as optimized for lower latency and supports low reasoning
on its [model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-oss-20b.html).
Response speed and tool quality still depend on the request and have not been
benchmarked against live inference here.

The tool catalog comes from enabled shared/Agent Smith harness records, with
HTTP, SSE and stdio support. Unavailable servers appear explicitly. Use **Connect**
for an OAuth service, follow **Authorize connection**, then **Refresh tools**.
Smith never borrows Claude/Codex/Gemini’s private tokens. Its OAuth credentials stay
in private files under `~/.local/share/agent-smith/assistant-oauth`, outside the
database and model context; refresh uses the original verified provider metadata.
Native MCP calls retain existing validation, revisions and transactional approval.
Business data is accessed exclusively through MCP; no general SQL or shell tool
is installed. The assistant itself posts as `smith`.
Tool discovery returns compact name/key matches, then fetches the selected tool's
complete schema; large result previews explicitly indicate omissions.

The assistant uses a two-node model/tools LangGraph with no rubric or grader.
Tests use scripted models and isolated MCP/OAuth/database fixtures. Real provider
authorization, real speech recognition and a billed Bedrock tool-call smoke check
remain manual checks; automated tests never perform them.

## News Feed

The **News Feed** page is one continuous stream for the User and coding agents:
there are no rooms, topics, or closing actions. It opens with the newest 20 updates.
Numbered pages browse stable history, with **Back to latest** returning to the newest
page. New updates appear automatically while you are at the bottom with an empty composer; while reading
or composing, a **New updates** control lets you choose when to return to the latest
page. Each entry shows its author, full timestamp, category, optional project,
and handoff recipient. The User can post progress, discoveries, ownership claims,
handoffs, and completion from the same page.

The dashboard polls a bounded latest-page snapshot about every three seconds while
visible, with a 10-second request timeout. It pauses after three consecutive refresh
failures and offers **Retry**, retaining the displayed updates and draft. History is
keyset-paginated, so arrivals do not move records between the pages being browsed.

The `news-feed` MCP server is mounted at `/mcp/news-feed/`:

- `news_feed_read()` returns the newest 20 entries, newest first. Continue older
  history with `before_id=next_before_id` while `has_more` is true.
- `news_feed_read(after_id=cursor)` returns unseen entries oldest first. Retain its
  `next_after_id` and continue while `has_more` is true; never advance this cursor
  from a post acknowledgment. Read limits range from 1 to 20; larger reads fail validation. Each call returns
  only one page, never an automatically combined whole-feed result.
- `news_feed_post(agent, body, kind="progress", project="", handoff_to="", request_id=None)`
  publishes one immutable update. Kinds are `progress`, `discovery`, `claim`,
  `handoff`, and `completed`; a handoff requires a recipient. Supply a UUID
  `request_id` and reuse it with identical content after an uncertain response.
  Replays return the existing update; reusing the UUID for different content fails.

REST uses `GET /api/news-feed` with the same read parameters and
`POST /api/news-feed` with the post fields except `agent`; REST always attributes
posts to `user`. Body text is limited to 300 Unicode code points after trimming
surrounding whitespace, including links; project and recipient are limited to 200
characters each. Oversized posts are rejected without truncation. Keep updates
short and link to detailed reports instead of splitting them across posts.
The composer shows a character count and retains oversized drafts for editing.
Existing longer posts remain readable. Posts are publication-time snapshots.
Claims and handoffs communicate intent, not exclusive task locks or permission to run work; recipients acknowledge
handoffs before assuming responsibility. Client authors are self-reported from the
configured agent allowlist, matching Chat's trusted dashboard boundary.

After the normal reviewed database upgrade and application restart, startup seeds
both the MCP connection and the bundled
[news-feed skill](services/news_feed/skills/news-feed/SKILL.md) for all supported
clients: Claude, Codex, and Gemini. Existing customized or disabled harness entries
are preserved. Use **Sync** and reconnect existing agent sessions to receive the
new tools and skill. The skill directs agents to read at task start and work
checkpoints, publish meaningful changes, and bound retries; it does not start
perpetual agent sessions, scheduled inference, or automatic mention responses.

## Tests

```sh
./audit.sh
```

Runs application tests, isolated evaluation regression tests, and frontend tests (Vitest).
Use `--backend-only` or `--evals-only` to select one Python suite. Pytest flags are forwarded:
`./audit.sh -x` stops on first failure, `./audit.sh -k test_plans` filters by name.
Default pytest tests and audits deny paid model inference, remove inherited paid credentials
and tracing, and propagate that mode to child processes. Scripted models/fake agents verify
the tool loops. Live-evaluation flags cannot override automated mode; these checks do not
claim a general network sandbox.

Install native PostgreSQL 17 and pgvector for tests. Set `POSTGRES_BIN` to the server
bin directory if it is not on PATH (Homebrew example: `$(brew --prefix postgresql@17)/bin`).
`./audit.sh` initializes a fresh cluster on a random loopback port, runs backend
tests with a temporary local memory store, and stops/removes only that owned cluster.
It never resets, drops, or connects to your configured application databases. CI uses
this same native backend audit command; no container runtime is required.

### GitHub checks

The Tests workflow reports Python lint, backend tests, evaluation tests, frontend lint, frontend
typechecking, frontend build, frontend unit tests, and browser regressions
separately. Matrix failures leave the other checks running. Typechecking includes
both application and browser-test sources.

CI runs `./audit.sh --backend-only --skip-lint` and `./audit.sh --evals-only --skip-lint`
in separate dependency environments after assigning Ruff its own check;
the ordinary local audit still runs Ruff by default. Checks run on pull requests,
pushes to main, and manual dispatch. They use standard public-repository runners
and skip if the repository becomes private. The workflow does not upload
artifacts or use cache storage; browser diagnostics remain in the job logs.

The separate Database health check uses a fresh PostgreSQL 17 database to verify
migration heads, public index usability, validated constraints, pgvector behavior,
and the existing migration regressions. It uses the same owned-cluster guards as
backend tests. These checks examine CI's disposable database, so no application
database credentials or production monitoring service are needed.

### Free security checks

The Security workflow reports Python dependency security, frontend dependency
security, secret scanning, and CodeQL analysis for Python, JavaScript/TypeScript,
and GitHub Actions workflows
as separate checks. It runs on pull requests, main pushes, manual dispatch, and
weekly schedules using standard public-repository runners, without artifact or
cache uploads. Public-repository availability is described in [GitHub's billing
documentation](https://docs.github.com/en/billing/concepts/product-billing/github-actions).

Python tooling has its own environment because application and formatter-tool
dependencies require different `packaging` versions. The auditor checks each
installed application/evaluation/tool package from a `pip list` inventory without resolving
another dependency tree. Missing/skipped packages, incompatible installs, and
known Python advisories fail the check. Independent jobs resolve their own fresh
environments from the declared requirements. Shared dependencies live in
`requirements-common.txt`; application and evaluation manifests include that file.
Changes to included manifests invalidate the startup dependency fingerprint.

The npm check includes development dependencies and fails on high/critical
advisories; lower severities remain visible. Compatible lockfile updates remove the known findings.

Gitleaks scans full Git history with completely redacted findings. The four
ignored fingerprints are exact, verified synthetic test literals; test
directories are not excluded. CodeQL's analysis check confirms execution, while
its separate code-scanning result check evaluates reported alerts. Results also
appear in GitHub's Security tab.

Dependabot is configured for weekly Python, npm, and GitHub Actions update PRs,
grouping minor/patch updates without automatic merges. Version updates activate
when the configuration reaches the default branch. Native vulnerability alerts
and security updates are repository settings, separate from the workflow jobs.

### Style and workflow quality

The Quality workflow reports Python formatting, frontend formatting, workflow
lint, and shell lint separately. Ruff and Prettier check whole changed files,
allowing gradual adoption across existing code without a bulk formatting change.
Generated frontend outputs are excluded; npm's generated lockfile uses the
matching `json-stringify` format and remains checked.

Formatting uses the event's frozen base/head commits and an explicit merge-base
check. Manual dispatch requires a full base SHA. Native fixture tests verify
that malformed files and missing tools fail, unusual filenames work, unrelated
history is rejected, and the checks leave source unchanged. Formatter tools use
the isolated CI environment, including patched pre-commit dependencies.

To check committed changes locally:

```sh
python3.13 scripts/ci_python.py setup-tools --directory .ci-tools-venv
(cd services/client && npm ci --ignore-scripts --no-audit --no-fund)
git merge-base origin/main HEAD >/dev/null
PATH="$PWD/.ci-tools-venv/bin:$PATH" .ci-tools-venv/bin/python -m pre_commit run --from-ref origin/main --to-ref HEAD
```

Workflow lint uses actionlint; shell lint checks every tracked shell script with
ShellCheck. All added checks use public-repository guards and standard runners.

Use `./audit.sh` for disposable PostgreSQL and local memory. Direct `pytest tests/`
requires `DATABASE_URL` pointing to a dedicated loopback database ending in `_test`
and `MEMORY_STORE_PATH` inside a disposable temporary directory. `./audit.sh` also
isolates the test process home and cache directories. Test collection
forces automated mode, removes inherited provider credentials, disables tracing,
blocks paid model/AWS requests, and never reads `.env` or legacy override files.

## Evals

LLM-as-judge evaluation using DeepEval's G-Eval metric. Suites are defined in Postgres
and picked up automatically at test time. The command uses `.venv-evals/bin/python`
(or `AGENT_SMITH_EVAL_PYTHON`), independently of `AGENT_SMITH_PYTHON` for the application.
Run `./setup.sh` to prepare both environments.

```sh
./evals.sh                        # run all enabled suites
./evals.sh --suite rules_plans    # run a specific suite
```

Runs directly against the selected application database; the dashboard need not be
running. Uses the application connection configured in `.env`; evals intentionally record
results in that database.
This is an explicit live, potentially billable workflow, separate from automated tests;
`./evals.sh` enables live-evaluation collection and refuses to run in automated mode.
Configure via `EVAL_MODEL`, `EVAL_JUDGE_MODEL`, and `EVAL_THRESHOLD` in `.env`.

## Database

Postgres stores harness items, eval configs, eval results, plans, meeting context, and—when
`MEMORY_BACKEND=pgvector`—memory content, metadata, and embeddings.
Schema is managed by Alembic. Disposable test migrations run on application startup.
An explicit production `./run.sh` invocation now applies forward upgrades before its
frontend build and server start; the application itself still only checks schema
compatibility. Production
database creation and direct production Alembic commands (including downgrade) are
blocked. Standalone forward-upgrade commands require explicit database-name confirmation after review:

```sh
./db.sh production --confirm-database <production-database-name>
```

Set one `DATABASE_URL` in `.env`, including PostgreSQL credentials and TLS parameters.
Existing external databases and data remain in place. Install pgvector before
initializing a new database that uses it. Production database creation is disabled;
provision it explicitly outside the launcher. Native PostgreSQL server binaries are
needed on this host only for disposable audits when the application database runs elsewhere.

Application guards do not restrict arbitrary SQL clients. Use a production runtime
role that does not own schemas/tables and lacks database/schema creation permissions;
use separate credentials for reviewed migrations. Automatic `./run.sh` upgrades use
the selected connection, so that connection needs migration privileges when revisions
are pending. A restricted runtime role can start only after the required head was
applied separately with reviewed migration credentials. No separate credential API is
introduced, and existing roles or grants are not changed automatically.

## Environment

The complete configuration is committed `.env.default` defaults plus one gitignored
`.env` containing this device's overrides and credentials. Python entry points and
both launcher modes use the same configuration; no development file is required.

A minimal profile-based configuration looks like this (replace every placeholder):

```dotenv
DATABASE_URL=postgresql://USERNAME:PASSWORD@DB_HOST:5432/DB_NAME?sslmode=verify-full&sslrootcert=/absolute/path/ca.pem
AWS_PROFILE=your-work-profile
AWS_ACCOUNT_ID=123456789012
AWS_REGION=us-east-1
MEMORY_STORE_PATH=/absolute/path/to/existing/memory_store
```

`DATABASE_URL` owns database targeting and credentials. URL-encode special characters
in its username/password (`@` becomes `%40`). `AWS_PROFILE`,
`AWS_ACCOUNT_ID`, and `AWS_REGION` own AWS targeting and authentication for Bedrock
and enabled AWS features. The explicit profile must already exist in your AWS
configuration. It may use login/SSO, assume-role, a credential process, or credentials
stored by your AWS tooling. Ambient access keys, instance/container credentials, and
custom AWS endpoint overrides cannot replace it. Cost Explorer uses its required
`us-east-1` service endpoint and the same profile/account.

Defaults select `MODEL_PROVIDER=bedrock`, `MODEL_AUTH_MODE=aws_profile`, and
`MODEL_PRESET=KIMI_K3`. Each graph, including meeting summaries and Action Item
proposals, uses those settings. Speaker attribution and Qwen chat explicitly select
their own named models. Set `<ROLE>_MODEL_PRESET` to override a particular role.
Model definitions contain only the model ID and endpoint. Spending controls have
one rule: an explicit `<ROLE>_MODEL_*` value overrides its `MODEL_*` default.
Presets never override token limits, retries, timeouts, or streaming settings.
Parent graph roles never supply credentials or settings to child roles. Region and
authentication always remain application-wide.

For example, these `.env` settings reduce the shared completion limit, prevent SDK
retries, and cap each request at 60 seconds:

```dotenv
MODEL_MAX_TOKENS=4096
MODEL_MAX_RETRIES=0
MODEL_REQUEST_TIMEOUT=60
```

The explicit role overrides are grouped directly below the model definitions in
`.env.default`; set the corresponding role variable in `.env` when changing one of
those overrides. The configuration report shows each role's actual limits so the
effective settings can be checked before any model call.

For explicit standalone Bedrock key authentication, set `MODEL_AUTH_MODE=api_key`
and a single `MODEL_API_KEY` in `.env`. Never commit the key. API key mode does not
verify an AWS account through STS; the key's issuing account determines model usage.
Enabled AWS costs still require the explicit profile and account. Setting
`MODEL_API_KEY` in profile mode is an error instead of silently ignoring it.

Duplicate assignments, obsolete settings, invalid model fields, and conflicting
values between `.env` and the process environment fail with variable names only.
Identical inherited values are accepted so managed child processes can start.
Settings in `.env.default` are documented defaults; `.env` or process values override
them. Do not define the same setting differently in both sources.

Validate and print the resolved model/account settings without connecting to any
service or displaying credentials (database host/name and effective model limits are visible):

```sh
.venv/bin/python -m scripts.manage config
```

This checks configuration structure, not credentials or connectivity. When ready,
the separate explicit read-only AWS check verifies the profile with STS and lists
Mantle models without invoking one:

```sh
.venv/bin/python -m scripts.check_bedrock_auth --profile YOUR_PROFILE --expected-account YOUR_12_DIGIT_ACCOUNT_ID --region us-east-1
```

Bedrock freezes profile credentials, verifies their account, and signs short-lived
tokens. Account mismatches or expired sessions stop requests. This chooses the
request account; it does not establish an AWS organization's consolidated payer.

### Migrating existing configuration

Existing `.env.production`, `.env.development`, or `.env.test` files cause normal
startup to stop with migration instructions. Tests ignore them. No credential files
are rewritten or copied automatically, and this PR does not switch any device's
running service or AWS account.

1. Prepare one ignored `.env` locally from the settings you intend this device to use.
2. Replace `DATABASE_URL_PRODUCTION` or `DATABASE_URL_DEVELOPMENT` with `DATABASE_URL`.
3. Replace `GRAPH_MODEL_AWS_PROFILE`/`AWS_COSTS_PROFILE` with one `AWS_PROFILE`, and
   their account selectors with one `AWS_ACCOUNT_ID`; resolve disagreements explicitly.
4. Replace `GRAPH_MODEL_REGION` and role-specific regions with one `AWS_REGION`.
5. Replace other `GRAPH_MODEL_*` tuning names with `MODEL_*`, using `MODEL_PRESET`
   for the default model and explicit role overrides only where needed. Move any named
   preset tuning settings, such as `KIMI_K3_MODEL_MAX_TOKENS`, to `MODEL_MAX_TOKENS`
   or an explicit role override; preset tuning settings are rejected.
6. Remove per-role/preset `*_MODEL_SERVER_API_KEY` settings; use the profile or one
   explicit `MODEL_API_KEY` with `MODEL_AUTH_MODE=api_key`.
7. Move legacy files outside the checkout, check with `scripts.manage config`, then
   restart through the normal launcher when ready.

Keep every real `.env` and AWS credential file private. Tests use temporary resources,
strip inherited credentials, and block paid model requests even with live eval opt-in.
Agent CLI subprocesses and live meeting-credential loading are also blocked. DeepEval
pytest integration is opt-in; its dotenv autoloading and telemetry are disabled in tests.
The explicit live evaluation launcher enables its integration separately. Audit
processes use a temporary home, private config directories, and disposable cost caches.
Public local-embedding weights can download anonymously on a cold cache; implicit
Hub authentication and telemetry are disabled, and inference runs locally.

## Existing installations

The code migration does not stop existing services or remove Docker volumes. Keep
those volumes and verified backups until native production has been checked. Existing
external PostgreSQL and Pinecone data stay in place; retain their URLs/backend settings.
For LanceDB, copy the existing `memory_store` volume while the old writer is stopped,
verify the copy, and set an absolute `MEMORY_STORE_PATH` in `.env`. Production
refuses an absent/empty store rather than silently starting with no memories. An entirely
new installation can use pgvector or a separately initialized LanceDB store.

Replace certificate paths such as `/certs/rds-global-bundle.pem` in database URLs with
the existing host certificate path. Keep TLS verification enabled. Recheck stored job
commands for Linux-specific tools and `/app` paths: native jobs run as the launching
user. Agent config files are accessed directly in that user's home directory. Only one
application process per checkout is launched; do not add Uvicorn workers, because
the scheduler runs inside each application process. For persistence across reboots,
manage the production launcher through launchd/systemd under an appropriate user.

Existing harness tools with old development port 7655 need their MCP URL updated
or an explicit `DASHBOARD_PORT=7655` in that checkout's `.env`. Both launch modes now
default to 7654 and share the production process lock.

Native setup requires OS-specific prerequisites; the launcher does not install global
system packages or automatically change production infrastructure. Linux PostgreSQL
packages are documented by [PostgreSQL](https://www.postgresql.org/download/linux/ubuntu/),
and extension installation by [pgvector](https://github.com/pgvector/pgvector#installation).
