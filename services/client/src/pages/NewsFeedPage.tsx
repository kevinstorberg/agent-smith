import { useRef, useState, type FormEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, type NewsFeedInput, type NewsFeedKind } from '../api';
import { MessageCard } from '../components/MessageCard';
import { DictationButton } from '../components/DictationButton';
import { COMPOSER_MAX_LENGTH } from '../constants';
import { useNewsFeed } from '../hooks/useNewsFeed';
import { usePageLifetime } from '../hooks/usePageLifetime';
import './newsFeed.css';

const UPDATE_TYPES: { value: NewsFeedKind; label: string }[] = [
  { value: 'progress', label: 'Progress' },
  { value: 'discovery', label: 'Discovery' },
  { value: 'claim', label: 'Taking ownership' },
  { value: 'handoff', label: 'Handoff' },
  { value: 'completed', label: 'Completed' },
];

export function NewsFeedPage() {
  const [body, setBody] = useState('');
  const [kind, setKind] = useState<NewsFeedKind>('progress');
  const [project, setProject] = useState('');
  const [handoffTo, setHandoffTo] = useState('');
  const [saving, setSaving] = useState(false);
  const [dictating, setDictating] = useState(false);
  const savingRef = useRef(false);
  const submission = useRef<{ signature: string; input: NewsFeedInput } | null>(
    null,
  );
  const [postError, setPostError] = useState<string | null>(null);
  const [published, setPublished] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const isMounted = usePageLifetime();
  const hasDraft = Boolean(
    body.trim() || project.trim() || handoffTo.trim() || kind !== 'progress',
  );
  const feed = useNewsFeed(
    () => !hasDraft && !dictating && (pane.current?.scrollTop ?? 0) <= 20,
  );

  function focusLatest() {
    if (!pane.current) return;
    pane.current.scrollTop = 0;
    pane.current.focus({ preventScroll: true });
  }

  async function navigate(action: () => Promise<boolean>) {
    if ((await action()) && isMounted()) focusLatest();
  }

  async function postUpdate(event: FormEvent) {
    event.preventDefault();
    if (
      savingRef.current ||
      dictating ||
      !body.trim() ||
      (kind === 'handoff' && !handoffTo.trim())
    )
      return;
    const fields = {
      body: body.trim(),
      kind,
      project: project.trim(),
      handoff_to: kind === 'handoff' ? handoffTo.trim() : '',
    };
    const signature = JSON.stringify(fields);
    if (submission.current?.signature !== signature) {
      submission.current = {
        signature,
        input: { ...fields, request_id: crypto.randomUUID() },
      };
    }
    savingRef.current = true;
    setSaving(true);
    setPostError(null);
    setPublished(false);
    try {
      await api.newsFeed.post(submission.current.input);
    } catch (error) {
      if (isMounted())
        setPostError(error instanceof Error ? error.message : String(error));
      savingRef.current = false;
      if (isMounted()) setSaving(false);
      return;
    }
    if (!isMounted()) return;
    submission.current = null;
    setBody('');
    setKind('progress');
    setProject('');
    setHandoffTo('');
    setPublished(true);
    savingRef.current = false;
    setSaving(false);
    // Publication is already confirmed; a failed refresh must not become a failed send.
    const refreshed = await feed.refreshAfterPost();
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

      <form
        className="card news-feed-composer"
        onSubmit={postUpdate}
        aria-label="Post an update"
      >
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
              value={project}
              disabled={saving}
              maxLength={200}
              onChange={(event) => setProject(event.target.value)}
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
                maxLength={200}
                onChange={(event) => setHandoffTo(event.target.value)}
                placeholder="Agent, person, or team"
              />
            </label>
          )}
        </div>
        <label>
          <span className="form-label">Update</span>
          <textarea
            className="input"
            value={body}
            disabled={saving}
            required
            maxLength={COMPOSER_MAX_LENGTH}
            onChange={(event) => setBody(event.target.value)}
            placeholder="What changed, what did you learn, or who is taking the next step?"
          />
        </label>
        <DictationButton
          value={body}
          onChange={setBody}
          onActiveChange={setDictating}
          disabled={saving}
        />
        <div className="news-feed-composer-actions">
          <span className="text-muted-sm">
            Posting as User · Markdown and links supported
          </span>
          <button
            className="btn btn-primary"
            disabled={
              saving ||
              dictating ||
              !body.trim() ||
              (kind === 'handoff' && !handoffTo.trim())
            }
          >
            {saving ? 'Posting...' : 'Post update'}
          </button>
        </div>
        {postError && (
          <div role="alert">
            {postError} Your draft is unchanged; retry to confirm publication.
          </div>
        )}
        {published && <p role="status">Update published.</p>}
      </form>

      <div className="news-feed-status">
        <span role="status">
          {feed.paused
            ? 'Updates paused'
            : feed.refreshError
              ? 'Reconnecting...'
              : feed.lastUpdated
                ? 'Live updates'
                : 'Connecting...'}
        </span>
        {feed.lastUpdated && (
          <span>
            Last updated{' '}
            <time dateTime={feed.lastUpdated.toISOString()}>
              {feed.lastUpdated.toLocaleTimeString()}
            </time>
          </span>
        )}
      </div>
      {feed.refreshError && (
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
              void feed.retry();
            }}
          >
            Retry
          </button>
        </div>
      )}
      {feed.historyError && (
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

      <section className="news-feed-panel">
        <nav className="news-feed-toolbar" aria-label="Feed history">
          <span>
            {feed.browsingHistory
              ? `Page ${feed.pageNumber}`
              : 'Latest updates'}
          </span>
          <div className="news-feed-page-actions">
            {(feed.hasNew || feed.browsingHistory) && (
              <button
                className="btn btn-primary"
                onClick={() => {
                  void navigate(feed.backToLatest);
                }}
              >
                {feed.browsingHistory ? 'Back to latest' : 'New updates'}
              </button>
            )}
            <button
              className="btn"
              disabled={feed.navigating || feed.pageNumber === 1}
              onClick={() => {
                void navigate(feed.newer);
              }}
            >
              Newer
            </button>
            <button
              className="btn"
              disabled={feed.navigating || !feed.page?.has_more}
              onClick={() => {
                void navigate(feed.older);
              }}
            >
              Older
            </button>
          </div>
        </nav>
        <div
          className="news-feed-updates"
          role="region"
          aria-label="News feed updates"
          tabIndex={0}
          ref={pane}
          aria-busy={feed.navigating || (!feed.page && feed.refreshing)}
        >
          {!feed.page && !feed.refreshError && (
            <p className="chat-empty">Loading updates...</p>
          )}
          {feed.page?.items.length === 0 && (
            <p className="chat-empty">
              No updates yet. Share what you’re working on.
            </p>
          )}
          {feed.page?.items.map((update) => (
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
            >
              <div className="markdown-content">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  skipHtml
                  components={{
                    img: ({ alt }) => <span>{alt || 'Image'}</span>,
                  }}
                >
                  {update.body}
                </ReactMarkdown>
              </div>
            </MessageCard>
          ))}
        </div>
      </section>
    </div>
  );
}
