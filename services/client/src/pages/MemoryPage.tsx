import { FilterCheckbox } from '../components/FilterCheckbox';
import { useState, useMemo, useEffect, useCallback } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import type { MemoryItem } from '../api';
import { Pagination } from '../components/Pagination';
import { CopyButton } from '../components/CopyButton';
import { useNotification } from '../context/useNotification';
import { usePagination } from '../hooks/usePagination';
import { useApiRead } from '../hooks/useApiRead';
import { usePolling } from '../hooks/usePolling';
import { useMemoryCursorPagination } from '../hooks/useMemoryCursorPagination';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { parseTags } from '../utils/tags';
import {
  PAGE_LIMITS,
  MEMORY_LIST_SORT_OPTIONS,
  MEMORY_SEARCH_SORT_OPTIONS,
} from '../constants';
import { useViewPreferences } from '../hooks/useViewPreferences';
import { parseViewField } from '../utils/viewPreferences';

export function MemoryPage() {
  const { notify } = useNotification();
  const preferences = useViewPreferences('memory');
  const setPreferenceField = preferences.setField;
  const {
    q: appliedQuery,
    repo: filterRepo,
    tags: filterTags,
    listSort,
    searchSort,
    meeting_only: meetingsOnly,
  } = preferences.values;
  const [queryDraft, setQueryDraft] = useState({
    applied: appliedQuery,
    restoredAt: preferences.restoreKey,
    input: appliedQuery,
  });
  if (
    queryDraft.applied !== appliedQuery ||
    queryDraft.restoredAt !== preferences.restoreKey
  )
    setQueryDraft({
      applied: appliedQuery,
      restoredAt: preferences.restoreKey,
      input:
        queryDraft.restoredAt === preferences.restoreKey &&
        queryDraft.input.trim() === appliedQuery.trim()
          ? queryDraft.input
          : appliedQuery,
    });
  const query = queryDraft.input;
  const setQuery = (input: string) => {
    setQueryDraft((previous) => ({ ...previous, input }));
    if (!input.trim()) preferences.setField('q', '');
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editRepo, setEditRepo] = useState('');
  const [editTags, setEditTags] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const debouncedQuery = useDebouncedValue(query.trim());
  useEffect(() => {
    if (
      debouncedQuery === query.trim() &&
      debouncedQuery !== appliedQuery.trim()
    )
      setPreferenceField('q', debouncedQuery);
  }, [debouncedQuery, query, appliedQuery, setPreferenceField]);
  const searchTerm = appliedQuery.trim();
  const repo = useDebouncedValue(filterRepo.trim());
  const tagText = useDebouncedValue(filterTags);
  const tagsArray = useMemo(() => parseTags(tagText), [tagText]);
  const mode = searchTerm ? 'search' : 'list';
  const sort = mode === 'search' ? searchSort : listSort;
  const sortOptions =
    mode === 'search' ? MEMORY_SEARCH_SORT_OPTIONS : MEMORY_LIST_SORT_OPTIONS;

  const capabilities = useApiRead(api.memory.config);
  const configured = capabilities.data !== null && !capabilities.error;
  const cursorMode =
    configured &&
    capabilities.data?.listing.mode === 'cursor' &&
    mode === 'list';
  const showFilters =
    configured && (mode === 'search' || capabilities.data?.listing.filters);
  const offsetPage = usePagination<MemoryItem>(
    async (limit, offset) => {
      const opts = {
        limit,
        offset,
        meeting_only: meetingsOnly,
        ...(repo ? { repo } : {}),
        ...(tagsArray.length ? { tags: tagsArray } : {}),
        ...(sort ? { sort } : {}),
      };
      if (searchTerm) return api.memory.search(searchTerm, opts);
      const result = await api.memory.list(opts);
      if (result.mode !== 'offset')
        throw new Error('Memory backend changed; reload the page');
      return result;
    },
    [
      searchTerm,
      meetingsOnly,
      repo,
      tagsArray,
      sort,
      capabilities.data?.listing.source,
    ],
    10,
    {
      ...preferences.pagination,
      enabled:
        configured &&
        !cursorMode &&
        repo === filterRepo.trim() &&
        tagText === filterTags,
    },
  );
  const fetchCursorPage = useCallback(
    async (limit: number, cursor: string | null) => {
      const result = await api.memory.list({
        limit,
        ...(cursor ? { cursor } : {}),
      });
      if (result.mode !== 'cursor')
        throw new Error('Memory backend changed; reload the page');
      return result;
    },
    [],
  );
  const cursorPage = useMemoryCursorPagination(fetchCursorPage, {
    enabled: Boolean(cursorMode),
    limit: preferences.values.limit,
    source: capabilities.data?.listing.source ?? '',
  });
  const items = cursorMode ? cursorPage.items : offsetPage.items;
  const loading =
    capabilities.loading ||
    Boolean(
      configured && (cursorMode ? cursorPage.loading : offsetPage.loading),
    );
  const error =
    capabilities.error ||
    (configured ? (cursorMode ? cursorPage.error : offsetPage.error) : null);
  const refresh = !configured
    ? capabilities.refresh
    : cursorMode
      ? cursorPage.refresh
      : offsetPage.refresh;
  const retry = !configured
    ? capabilities.refresh
    : cursorMode
      ? cursorPage.retry
      : offsetPage.refresh;
  const controlsDisabled =
    loading || saving || !!editingId || !!confirmDeleteId;
  usePolling(() => refresh(), { intervalMs: null, enabled: !controlsDisabled });

  const onSortChange = (value: string) => {
    if (mode === 'search')
      preferences.setField(
        'searchSort',
        parseViewField('memory', 'searchSort', value),
      );
    else
      preferences.setField(
        'listSort',
        parseViewField('memory', 'listSort', value),
      );
  };

  const startEdit = (item: MemoryItem) => {
    setEditingId(item.id);
    setEditContent(item.content);
    setEditRepo(item.repo || '');
    setEditTags(item.tags?.join(', ') || '');
  };

  const cancelEdit = () => {
    setEditingId(null);
  };

  const saveEdit = async (id: string) => {
    setSaving(true);
    try {
      const tags = parseTags(editTags);
      await api.memory.update(id, {
        content: editContent,
        repo: editRepo || undefined,
        tags: tags.length ? tags : undefined,
      });
      setEditingId(null);
      await refresh();
    } catch (err) {
      notify(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
    setSaving(false);
  };

  const deleteMemory = async (id: string) => {
    setSaving(true);
    try {
      await api.memory.remove(id);
      setConfirmDeleteId(null);
      await refresh();
    } catch (err) {
      notify(
        `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
    setSaving(false);
  };

  return (
    <div className="memory-page">
      <div className="page-header">
        <h2 className="page-title">Memory</h2>
        <button
          className="btn"
          disabled={controlsDisabled}
          onClick={() => refresh()}
        >
          Refresh
        </button>
      </div>

      <div className="search-bar memory-controls">
        <label>
          <span className="form-label">Search memories</span>
          <input
            placeholder="Semantic search..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {query && (
          <button className="btn" onClick={() => setQuery('')}>
            Clear
          </button>
        )}
      </div>

      {showFilters && (
        <div className="search-bar memory-controls">
          <label>
            <span className="form-label">Repository</span>
            <input
              className="input"
              placeholder="Filter by repo"
              value={filterRepo}
              onChange={(e) => preferences.setField('repo', e.target.value)}
            />
          </label>
          <label>
            <span className="form-label">Tags</span>
            <input
              className="input"
              placeholder="Filter by tags (comma-separated)"
              value={filterTags}
              onChange={(e) => preferences.setField('tags', e.target.value)}
            />
          </label>
          <label>
            <span className="form-label">Sort</span>
            <select
              id="memory-sort"
              aria-label="Sort"
              className="pagination-select"
              value={sort}
              onChange={(e) => onSortChange(e.target.value)}
            >
              {sortOptions
                .filter(
                  (opt) =>
                    mode === 'search' ||
                    capabilities.data?.listing.sort_options.includes(opt.value),
                )
                .map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
            </select>
          </label>
          <FilterCheckbox
            checked={meetingsOnly}
            onChange={(event) =>
              preferences.setField('meeting_only', event.target.checked)
            }
          >
            Meetings only
          </FilterCheckbox>
        </div>
      )}

      {cursorMode && (
        <div className="text-muted-sm" style={{ marginBottom: 12 }}>
          <div>Memory ID order</div>
          <div>
            Use semantic search to filter by repository, tags, or meetings.
          </div>
        </div>
      )}
      {configured && mode === 'search' && (
        <p className="text-muted-sm">
          Search results are limited to the top{' '}
          {capabilities.data?.search.max_candidates} semantic matches.
        </p>
      )}
      {showFilters && tagsArray.length > 0 && (
        <div className="text-muted-sm" style={{ marginTop: 4 }}>
          Tag filter (AND): {tagsArray.join(' + ')}
        </div>
      )}

      {loading && <div className="loading">Loading...</div>}
      {error && (
        <div role="alert" className="card">
          Could not load memories.{' '}
          <button
            className="btn btn-sm"
            disabled={controlsDisabled}
            onClick={() => retry()}
          >
            Retry
          </button>
          {cursorMode && (
            <button
              className="btn btn-sm"
              disabled={controlsDisabled}
              onClick={() => cursorPage.restart()}
            >
              Restart from first page
            </button>
          )}
        </div>
      )}

      {!loading && !error && items.length === 0 && (
        <div className="loading">
          {cursorMode
            ? 'No memories on this page'
            : mode === 'search'
              ? 'No results found'
              : meetingsOnly || filterRepo || tagsArray.length > 0
                ? 'No memories match the current filters'
                : 'No memories yet'}
        </div>
      )}

      {!loading &&
        (!error || cursorMode) &&
        items.map((item) => {
          const isEditing = editingId === item.id;

          return (
            <div key={item.id} className="card">
              <div>
                {isEditing ? (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <label
                      style={{
                        fontSize: 12,
                        fontWeight: 500,
                        color: 'var(--text-muted)',
                        textTransform: 'uppercase' as const,
                      }}
                    >
                      Content
                    </label>
                    <textarea
                      style={{
                        background: 'var(--bg)',
                        border: '1px solid var(--border)',
                        borderRadius: 'var(--radius)',
                        color: 'var(--text)',
                        padding: 10,
                        fontFamily: 'var(--font)',
                        fontSize: 13,
                        width: '100%',
                        minHeight: 120,
                        resize: 'vertical',
                      }}
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                    />
                    <div style={{ display: 'flex', gap: 12 }}>
                      <div style={{ flex: 1 }}>
                        <label
                          style={{
                            fontSize: 12,
                            fontWeight: 500,
                            color: 'var(--text-muted)',
                            textTransform: 'uppercase' as const,
                            display: 'block',
                            marginBottom: 4,
                          }}
                        >
                          Repo
                        </label>
                        <input
                          className="input"
                          value={editRepo}
                          onChange={(e) => setEditRepo(e.target.value)}
                          placeholder="e.g. agent-smith"
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      <div style={{ flex: 2 }}>
                        <label
                          style={{
                            fontSize: 12,
                            fontWeight: 500,
                            color: 'var(--text-muted)',
                            textTransform: 'uppercase' as const,
                            display: 'block',
                            marginBottom: 4,
                          }}
                        >
                          Tags (comma-separated)
                        </label>
                        <input
                          className="input"
                          value={editTags}
                          onChange={(e) => setEditTags(e.target.value)}
                          placeholder="e.g. architecture, convention"
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                      <button
                        className="btn btn-success"
                        onClick={(e) => {
                          e.stopPropagation();
                          saveEdit(item.id);
                        }}
                        disabled={saving}
                      >
                        {saving ? 'Saving...' : 'Save'}
                      </button>
                      <button
                        className="btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          cancelEdit();
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{ marginBottom: 8, fontSize: 13, lineHeight: 1.6 }}
                  >
                    {item.content}
                  </div>
                )}
              </div>

              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  marginTop: isEditing ? 12 : 0,
                }}
              >
                {item.from_meeting && (
                  <span className="tag tag-info">Meeting</span>
                )}
                {item.from_meeting && item.source_id && (
                  <Link
                    className="text-muted-sm"
                    to={`/meetings/${encodeURIComponent(item.source_id)}`}
                  >
                    Source meeting
                  </Link>
                )}
                {item.repo && <span className="tag tag-info">{item.repo}</span>}
                {item.context_tags
                  ?.filter((tag) => !item.tags?.includes(tag))
                  .map((tag) => (
                    <span
                      key={`context-${tag}`}
                      className="tag"
                      title="Meeting topic"
                    >
                      {tag}
                    </span>
                  ))}
                {item.tags?.map((t) => (
                  <span key={t} className="tag">
                    {t}
                  </span>
                ))}
                {(
                  [
                    ['Created', item.created_at],
                    ['Last accessed', item.last_accessed_at],
                  ] as const
                ).map(([label, timestamp]) => (
                  <span key={label} className="text-muted-sm">
                    {label}:{' '}
                    {timestamp ? (
                      <time dateTime={timestamp}>
                        {new Date(timestamp).toLocaleString()}
                      </time>
                    ) : (
                      'Unavailable'
                    )}
                  </span>
                ))}
                {!isEditing && (
                  <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                    <CopyButton text={item.content} className="btn-sm" />
                    <button
                      className="btn btn-sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        startEdit(item);
                      }}
                    >
                      Edit
                    </button>
                    {confirmDeleteId === item.id ? (
                      <>
                        <span
                          style={{
                            color: 'var(--warning)',
                            fontSize: 12,
                            alignSelf: 'center',
                          }}
                        >
                          Delete?
                        </span>
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteMemory(item.id);
                          }}
                          disabled={saving}
                        >
                          {saving ? '...' : 'Yes'}
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteId(null);
                          }}
                        >
                          No
                        </button>
                      </>
                    ) : (
                      <button
                        className="btn btn-danger btn-sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteId(item.id);
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

      {cursorMode ? (
        <nav className="pagination" aria-label="Pagination">
          <div className="pagination-layout">
            <div className="pagination-summary">
              <label
                className="pagination-page-size"
                htmlFor="memory-page-size"
              >
                <span>Rows per page</span>
                <select
                  id="memory-page-size"
                  className="pagination-select"
                  value={preferences.values.limit}
                  disabled={controlsDisabled}
                  onChange={(event) =>
                    preferences.setField(
                      'limit',
                      parseViewField(
                        'memory',
                        'limit',
                        Number(event.target.value),
                      ),
                    )
                  }
                >
                  {PAGE_LIMITS.map((value) => (
                    <option key={value} value={value}>
                      {value} / page
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="pagination-controls">
              <span className="pagination-info" aria-current="page">
                Page {cursorPage.page}
              </span>
              <button
                type="button"
                className="pagination-btn"
                disabled={controlsDisabled || !cursorPage.hasPrevious}
                onClick={cursorPage.previous}
              >
                Previous
              </button>
              <button
                type="button"
                className="pagination-btn"
                disabled={controlsDisabled || !cursorPage.hasNext}
                onClick={cursorPage.next}
              >
                Next
              </button>
            </div>
          </div>
        </nav>
      ) : (
        !loading &&
        !error && (
          <Pagination
            total={offsetPage.total}
            limit={offsetPage.limit}
            offset={offsetPage.offset}
            onPageChange={offsetPage.setOffset}
            onLimitChange={offsetPage.setLimit}
            disabled={controlsDisabled}
          />
        )
      )}
    </div>
  );
}
