import { FeedPanel } from '../components/FeedPanel';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { api, type NewsFeedInput, type NewsFeedKind } from '../api';
import { Pagination } from '../components/Pagination';
import { MessageCard } from '../components/MessageCard';
import { DictationButton } from '../components/DictationButton';
import { DictationSubmit } from '../components/DictationSubmit';
import { useDictationComposer } from '../hooks/useDictationComposer';
import { withSubmissionLock } from '../utils/submissionLock';
import { FilterBar } from '../components/FilterBar';
import {
  NEWS_FEED_BODY_MAX_LENGTH,
  NEWS_FEED_PAGE_SIZE,
  NEWS_FEED_LABEL_MAX_LENGTH,
} from '../constants';
import { useNewsFeed } from '../hooks/useNewsFeed';
import { usePageLifetime } from '../hooks/usePageLifetime';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import './newsFeed.css';

const UPDATE_TYPES: { value: NewsFeedKind; label: string }[] = [
  { value: 'progress', label: 'Progress' },
  { value: 'discovery', label: 'Discovery' },
  { value: 'claim', label: 'Taking ownership' },
  { value: 'handoff', label: 'Handoff' },
  { value: 'completed', label: 'Completed' },
];

function updateLength(value: string): number {
  return Array.from(value.trim()).length;
}

export function NewsFeedPage() {
  const [body, setBody] = useState('');
  const characterCount = updateLength(body);
  const bodyTooLong = characterCount > NEWS_FEED_BODY_MAX_LENGTH;
  const [kind, setKind] = useState<NewsFeedKind>('progress');
  const [postProject, setPostProject] = useState('');
  const [filterProject, setFilterProject] = useState('');
  const queryProject = useDebouncedValue(filterProject.trim());
  const filterPending = queryProject !== filterProject.trim();
  const [handoffTo, setHandoffTo] = useState('');
  const [saving, setSaving] = useState(false);
  const {
    inputRef,
    dictationRef,
    active: dictating,
    onActiveChange,
    onKeyDown,
    snapshotAndStop,
    getSnapshot,
  } = useDictationComposer(body, setBody);
  const savingRef = useRef(false);
  const submission = useRef<{ signature: string; input: NewsFeedInput } | null>(
    null,
  );
  const [postError, setPostError] = useState<string | null>(null);
  const [published, setPublished] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const isMounted = usePageLifetime();
  const hasDraft = Boolean(
    body.trim() ||
    postProject.trim() ||
    handoffTo.trim() ||
    kind !== 'progress',
  );
  const feed = useNewsFeed(() => {
    const element = pane.current;
    return (
      !hasDraft &&
      !dictating &&
      !filterPending &&
      (!element ||
        element.scrollHeight - element.scrollTop - element.clientHeight <= 80)
    );
  }, queryProject);
  const currentRefreshAfterPost = useRef(feed.refreshAfterPost);
  useLayoutEffect(() => {
    currentRefreshAfterPost.current = feed.refreshAfterPost;
  }, [feed.refreshAfterPost]);
  const page = filterPending ? null : feed.page;

  useLayoutEffect(() => {
    const element = pane.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [feed.page]);

  function focusLatest() {
    if (!pane.current) return;
    pane.current.scrollTop = pane.current.scrollHeight;
    pane.current.focus({ preventScroll: true });
  }

  async function navigate(action: () => Promise<boolean>) {
    if ((await action()) && isMounted()) focusLatest();
  }

  async function postUpdate(event: FormEvent) {
    event.preventDefault();
    const draft = getSnapshot().trim();
    if (
      !draft ||
      updateLength(draft) > NEWS_FEED_BODY_MAX_LENGTH ||
      (kind === 'handoff' && !handoffTo.trim())
    )
      return;
    const acknowledged = await withSubmissionLock(savingRef, async () => {
      setSaving(true);
      setPostError(null);
      setPublished(false);
      try {
        const submittedBody = snapshotAndStop().trim();
        if (
          !submittedBody ||
          updateLength(submittedBody) > NEWS_FEED_BODY_MAX_LENGTH
        )
          return false;
        const fields = {
          body: submittedBody,
          kind,
          project: postProject.trim(),
          handoff_to: kind === 'handoff' ? handoffTo.trim() : '',
        };
        const signature = JSON.stringify(fields);
        if (submission.current?.signature !== signature) {
          submission.current = {
            signature,
            input: { ...fields, request_id: crypto.randomUUID() },
          };
        }
        await api.newsFeed.post(submission.current.input);
        if (!isMounted()) return false;
        submission.current = null;
        setBody('');
        setKind('progress');
        setPostProject('');
        setHandoffTo('');
        setPublished(true);
        return true;
      } catch (error) {
        if (isMounted())
          setPostError(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        if (isMounted()) setSaving(false);
      }
    });
    if (!acknowledged) return;
    // Publication is already confirmed; a failed refresh must not become a failed send.
    const refreshed = await currentRefreshAfterPost.current();
    if (refreshed && isMounted()) focusLatest();
  }

  return (
    <div className="news-feed-page">
      <header className="page-header">
        <div>
          <h2 className="page-title">News Feed</h2>
          <p className="chat-subtitle">
            Progress, discoveries, and handoffs from you and your agents.
          </p>
        </div>
      </header>

      <FilterBar
        className="news-feed-filters"
        nameLabel="Filter by project"
        namePlaceholder="All projects (exact name)"
        nameMaxLength={NEWS_FEED_LABEL_MAX_LENGTH}
        nameValue={filterProject}
        onNameChange={setFilterProject}
      >
        <button
          type="button"
          className="btn"
          aria-label="Clear project filter"
          disabled={!filterProject}
          onClick={() => setFilterProject('')}
        >
          Clear
        </button>
      </FilterBar>

      <FeedPanel
        label="News Feed"
        className="news-feed-panel"
        viewportRef={pane}
      >
        <div className="news-feed-status">
          <span role="status">
            {filterPending
              ? 'Updating project filter...'
              : feed.paused
                ? 'Updates paused'
                : feed.refreshError
                  ? 'Reconnecting...'
                  : feed.lastUpdated
                    ? 'Live updates'
                    : 'Connecting...'}
          </span>
          {!filterPending && feed.lastUpdated && (
            <span>
              Last updated{' '}
              <time dateTime={feed.lastUpdated.toISOString()}>
                {feed.lastUpdated.toLocaleTimeString()}
              </time>
            </span>
          )}
        </div>
        {!filterPending && feed.refreshError && (
          <div className="news-feed-error" role="alert">
            <span>
              {feed.page
                ? 'Could not refresh the news feed.'
                : 'Could not load the news feed.'}{' '}
              {feed.refreshError}{' '}
              {feed.paused
                ? 'Automatic updates paused after three attempts.'
                : 'Trying again shortly.'}
            </span>
            <button
              className="btn"
              disabled={feed.refreshing}
              onClick={() => {
                void navigate(async () => {
                  const refreshed = await feed.retry();
                  return refreshed ? feed.backToLatest() : false;
                });
              }}
            >
              Retry
            </button>
          </div>
        )}
        {!filterPending && feed.historyError && (
          <div className="news-feed-error" role="alert">
            <span>
              Could not load that page; your current updates are still here.
            </span>
            <button
              className="btn"
              disabled={feed.navigating}
              onClick={() => {
                void navigate(feed.retryHistory);
              }}
            >
              Retry page
            </button>
          </div>
        )}

        <div className="news-feed-toolbar">
          {page && (
            <Pagination
              total={page.total}
              limit={NEWS_FEED_PAGE_SIZE}
              offset={(feed.pageNumber - 1) * NEWS_FEED_PAGE_SIZE}
              disabled={feed.navigating}
              onPageChange={(offset) => {
                void navigate(() => feed.goToPage(offset));
              }}
            />
          )}
          {!filterPending && (feed.hasNew || feed.browsingHistory) && (
            <button
              className="btn btn-primary"
              onClick={() => {
                void navigate(feed.backToLatest);
              }}
            >
              {feed.browsingHistory ? 'Back to latest' : 'New updates'}
            </button>
          )}
        </div>
        <div className="chat-transcript-area">
          <div
            className="chat-transcript news-feed-updates"
            role="region"
            aria-label="News feed updates"
            tabIndex={0}
            aria-busy={
              filterPending || feed.navigating || (!page && feed.refreshing)
            }
          >
            {!page && (!feed.refreshError || filterPending) && (
              <p className="chat-empty">Loading updates...</p>
            )}
            {page?.items.length === 0 && (
              <p className="chat-empty">
                {queryProject
                  ? 'No updates for this project.'
                  : 'No updates yet. Share what you’re working on.'}
              </p>
            )}
            {[...(page?.items ?? [])].reverse().map((update) => (
              <MessageCard
                key={update.id}
                author={update.author}
                createdAt={update.created_at}
                body={update.body}
                fullDate
                className="news-feed-update"
                metadata={
                  <div className="news-feed-update-details">
                    <span className="tag">
                      {UPDATE_TYPES.find((type) => type.value === update.kind)
                        ?.label ?? update.kind}
                    </span>
                    {update.project && <span>Project: {update.project}</span>}
                    {update.handoff_to && (
                      <span>Hand off to: {update.handoff_to}</span>
                    )}
                  </div>
                }
              />
            ))}
          </div>
        </div>
        <form
          className="chat-composer news-feed-composer"
          onSubmit={postUpdate}
          aria-label="Post an update"
        >
          <details className="news-feed-options">
            <summary>Post details</summary>
            <div className="news-feed-fields">
              <label>
                <span className="form-label">Update type</span>
                <select
                  className="input"
                  value={kind}
                  disabled={saving}
                  onChange={(event) => {
                    setKind(event.target.value as NewsFeedKind);
                    setHandoffTo('');
                  }}
                >
                  {UPDATE_TYPES.map((type) => (
                    <option key={type.value} value={type.value}>
                      {type.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span className="form-label">Project (optional)</span>
                <input
                  className="input"
                  value={postProject}
                  disabled={saving}
                  maxLength={NEWS_FEED_LABEL_MAX_LENGTH}
                  onChange={(event) => setPostProject(event.target.value)}
                  placeholder="A project or repository"
                />
              </label>
              {kind === 'handoff' && (
                <label>
                  <span className="form-label">Hand off to</span>
                  <input
                    className="input"
                    value={handoffTo}
                    disabled={saving}
                    required
                    maxLength={NEWS_FEED_LABEL_MAX_LENGTH}
                    onChange={(event) => setHandoffTo(event.target.value)}
                    placeholder="Agent, person, or team"
                  />
                </label>
              )}
            </div>
          </details>
          <div className="news-feed-compose-row dictation-composer-row">
            <div className="dictation-field">
              <textarea
                ref={inputRef}
                className="input"
                aria-label="Update"
                aria-describedby="news-feed-body-count"
                aria-invalid={bodyTooLong}
                value={body}
                disabled={saving}
                required
                onChange={(event) => setBody(event.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Share an update as User"
              />
              <DictationButton
                ref={dictationRef}
                value={body}
                onChange={setBody}
                onActiveChange={onActiveChange}
                disabled={saving}
              />
            </div>
            <DictationSubmit
              active={dictating}
              label={saving ? 'Posting...' : 'Post update'}
              disabled={
                saving ||
                !body.trim() ||
                bodyTooLong ||
                (kind === 'handoff' && !handoffTo.trim())
              }
            />
          </div>
          <span id="news-feed-body-count" className="text-muted-sm">
            {characterCount} / {NEWS_FEED_BODY_MAX_LENGTH} characters
          </span>
          {bodyTooLong && (
            <span role="alert">
              Shorten your update to {NEWS_FEED_BODY_MAX_LENGTH} characters
              before posting.
            </span>
          )}
          <span className="text-muted-sm">
            Posting as User · Markdown and HTML formatting supported
          </span>
          {postError && (
            <div role="alert">
              {postError} Your draft is unchanged; retry to confirm publication.
            </div>
          )}
          {published && <p role="status">Update published.</p>}
        </form>
      </FeedPanel>
    </div>
  );
}
