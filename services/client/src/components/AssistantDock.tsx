import { request as requestJSON } from '../api';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ActionReceiptCard,
  type AssistantAction as Action,
} from './ActionReceiptCard';
import { DictationButton } from './DictationButton';
import { DictationSubmit } from './DictationSubmit';
import { useDictationComposer } from '../hooks/useDictationComposer';
import { withSubmissionLock } from '../utils/submissionLock';
import { MessageCard } from './MessageCard';
import { TranscriptScroll } from './TranscriptScroll';
import './assistant.css';
import { usePageRefresh } from '../context/usePageRefresh';

type Snapshot = {
  id: string;
  messages: {
    id?: number;
    type: string;
    data: { content: unknown; id?: string; tool_calls?: { id: string }[] };
  }[];
  turn: { id?: string; status: string; error: string | null } | null;
  actions: Action[];
  page?: {
    total: number;
    first: number;
    last: number;
    before_id: number | null;
  };
};
type Submission = {
  id: string;
  body: string;
  status: 'sending' | 'accepted' | 'failed';
};
type ToolStatus = { key: string; name: string; status: string };
type ModelInfo = {
  model: string;
  region: string;
  profile: string;
  account: string | null;
};

function api<T>(path: string, body?: unknown): Promise<T> {
  return requestJSON<T>(
    '/api/assistant' + path,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
    70000,
  );
}

function savedConversation(): string {
  try {
    return localStorage.getItem('smith-conversation') || '';
  } catch {
    return '';
  }
}

export function AssistantDock() {
  const { refreshPage } = usePageRefresh();
  const completed = useRef<{ conversation: string; ids: Set<string> } | null>(
    null,
  );
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const {
    inputRef,
    dictationRef,
    active: voiceActive,
    onActiveChange,
    onKeyDown,
    snapshotAndStop,
    getSnapshot,
  } = useDictationComposer(draft, setDraft);
  const [conversation, setConversation] = useState(savedConversation);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [submission, setSubmission] = useState<Submission | null>(null);
  const submissionRef = useRef<Submission | null>(null);
  const [history, setHistory] = useState<(number | null)[]>([null]);
  const beforeId = history.at(-1) ?? null;
  const [historyLoading, setHistoryLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [model, setModel] = useState<ModelInfo | null>(null);
  const [servers, setServers] = useState<ToolStatus[]>([]);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [workingAction, setWorkingAction] = useState('');
  const [connection, setConnection] = useState<{
    id: string;
    url: string | null;
    status: string;
  } | null>(null);
  const request = useRef<{ id: string; body: string } | null>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const [sentRequest, setSentRequest] = useState<string | null>(null);
  const current = useRef({ conversation, busy });
  const generation = useRef(0);
  const submitting = useRef(false);

  function updateSubmission(value: Submission | null) {
    submissionRef.current = value;
    setSubmission(value);
  }

  useEffect(() => {
    if (!open && wasOpen.current)
      launcher.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    current.current = { conversation, busy };
  }, [conversation, busy]);

  const accept = useCallback(
    (value: Snapshot, history = false) => {
      const known =
        completed.current?.conversation === value.id
          ? completed.current.ids
          : null;
      const ids = new Set(
        value.actions
          .filter((action) => action.status === 'completed')
          .map((action) => action.id),
      );
      if ((known || !history) && [...ids].some((id) => !known?.has(id)))
        refreshPage();
      completed.current = { conversation: value.id, ids };
      const pending = submissionRef.current;
      if (
        pending &&
        value.messages.some((message) => message.data.id === pending.id)
      ) {
        submissionRef.current = null;
        setSubmission(null);
        setError('');
        if (request.current?.id === pending.id) request.current = null;
      }
      setSnapshot(value);
      setHistoryLoading(false);
      setBusy(value.turn?.status === 'running');
    },
    [refreshPage],
  );

  const refreshTools = useCallback(async (refresh = false) => {
    setToolsLoading(true);
    try {
      const value = await api<{ servers: ToolStatus[] }>(
        '/tools' + (refresh ? '?refresh=true' : ''),
      );
      setServers(value.servers);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not load tools.',
      );
    } finally {
      setToolsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let active = true;
    api<ModelInfo>('/config')
      .then((value) => {
        if (active) setModel(value);
      })
      .catch((cause) => {
        if (active) setError(cause.message);
      });
    void refreshTools();
    inputRef.current?.focus();
    return () => {
      active = false;
    };
  }, [open, refreshTools, inputRef]);

  useEffect(() => {
    if ((!open && !busy) || !conversation) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = generation.current;
      try {
        const value = await api<Snapshot>(
          '/conversations/' +
            conversation +
            (beforeId ? '?before_id=' + beforeId : ''),
        );
        if (active && version === generation.current && !submitting.current)
          accept(value, true);
      } catch (cause) {
        if (active && version === generation.current) setHistoryLoading(false);
        if (active && version === generation.current)
          setError(
            cause instanceof Error
              ? cause.message
              : 'Could not load conversation.',
          );
      } finally {
        if (active) timer = setTimeout(() => void poll(), 1500);
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, busy, conversation, accept, beforeId]);

  useEffect(() => {
    const stopOnLeave = () => {
      if (current.current.busy && current.current.conversation) {
        void fetch(
          '/api/assistant/conversations/' +
            current.current.conversation +
            '/stop',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            keepalive: true,
          },
        ).catch(() => undefined);
      }
    };
    window.addEventListener('pagehide', stopOnLeave);
    return () => {
      window.removeEventListener('pagehide', stopOnLeave);
      stopOnLeave();
    };
  }, []);

  useEffect(() => {
    if (!connection || connection.status !== 'connecting') return;
    let active = true;
    const timer = setTimeout(() => {
      api<{ id: string; url: string | null; status: string }>(
        '/connections/' + connection.id,
      )
        .then((value) => {
          if (active) setConnection(value);
        })
        .catch(() => {
          if (active)
            setConnection({
              ...connection,
              url: null,
              status: 'Connection expired; try Connect again.',
            });
        });
    }, 1500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [connection]);

  function close() {
    try {
      snapshotAndStop();
    } catch {
      setError(
        'Voice typing could not stop normally; check your browser microphone controls.',
      );
    }
    setOpen(false);
  }

  async function send(retry?: Submission) {
    if ((!retry && !getSnapshot().trim()) || busy || workingAction) return;
    await withSubmissionLock(submitting, async () => {
      generation.current += 1;
      setError('');
      let outgoingId: string | null = null;
      try {
        const visible = snapshotAndStop().trim();
        const body = retry?.body ?? visible;
        if (request.current?.body !== body)
          request.current = { id: retry?.id ?? crypto.randomUUID(), body };
        const outgoing = { ...request.current, status: 'sending' as const };
        outgoingId = outgoing.id;
        updateSubmission(outgoing);
        setHistory([null]);
        setHistoryLoading(false);
        setSentRequest(outgoing.id);
        if (!retry)
          setDraft((current) => (current.trim() === body ? '' : current));
        setBusy(true);
        let id = conversation;
        if (!id) {
          id = (await api<{ id: string }>('/conversations', {})).id;
          setConversation(id);
          try {
            localStorage.setItem('smith-conversation', id);
          } catch {
            /* Browser storage is optional. */
          }
        }
        const value = await api<Snapshot>('/conversations/' + id + '/send', {
          request_id: outgoing.id,
          body,
          confirm_all: confirmAll,
        });
        if (submissionRef.current?.id === outgoing.id)
          updateSubmission({ ...outgoing, status: 'accepted' });
        accept(value);
        request.current = null;
      } catch (cause) {
        const pending = submissionRef.current;
        if (pending && pending.id === outgoingId) {
          updateSubmission({ ...pending, status: 'failed' });
        }
        setError(
          cause instanceof Error
            ? cause.message
            : 'Could not send; check the conversation before retrying.',
        );
        setBusy(false);
      }
    });
  }

  async function stop() {
    generation.current += 1;
    setHistory([null]);
    if (!conversation) return;
    try {
      accept(
        await api<Snapshot>('/conversations/' + conversation + '/stop', {}),
      );
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not stop; the server execution limit still applies.',
      );
    }
  }

  async function decide(action: Action, apply: boolean) {
    generation.current += 1;
    setHistory([null]);
    setWorkingAction(action.id);
    setError('');
    try {
      accept(
        await api<Snapshot>(
          '/conversations/' + conversation + '/actions/' + action.id,
          { apply },
        ),
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not apply this action.',
      );
    } finally {
      setWorkingAction('');
    }
  }

  function newConversation() {
    if (busy || voiceActive || workingAction) return;
    generation.current += 1;
    setConversation('');
    setSnapshot(null);
    updateSubmission(null);
    setHistory([null]);
    completed.current = null;
    setError('');
    request.current = null;
    try {
      localStorage.removeItem('smith-conversation');
    } catch {
      /* Browser storage is optional. */
    }
  }

  async function connect(server: ToolStatus) {
    setError('');
    try {
      setConnection(
        await api<{ id: string; url: string | null; status: string }>(
          '/connect/' + encodeURIComponent(server.key),
          {},
        ),
      );
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not connect this server.',
      );
    }
  }

  function actionsFor(message: Snapshot['messages'][number]) {
    return (
      snapshot?.actions.filter(
        (action) =>
          (message.id !== undefined && action.message_id === message.id) ||
          message.data.tool_calls?.some((call) => call.id === action.call_id),
      ) ?? []
    );
  }
  const linkedActions = new Set(
    snapshot?.messages.flatMap((message) =>
      actionsFor(message).map((action) => action.id),
    ),
  );
  const unlinked =
    snapshot?.actions.filter((action) => !linkedActions.has(action.id)) ?? [];
  const currentActions = unlinked.filter(
    (action, index) =>
      action.status === 'pending' ||
      action.status === 'executing' ||
      (beforeId === null &&
        (action.turn_id === snapshot?.turn?.id ||
          (!action.turn_id && index < 3))),
  );
  const earlierActions = unlinked.filter(
    (action) => !currentActions.includes(action),
  );

  function changeHistory(cursors: (number | null)[]) {
    generation.current += 1;
    setHistoryLoading(true);
    setError('');
    setHistory(cursors);
  }
  function renderAction(action: Action) {
    return (
      <ActionReceiptCard
        key={action.id}
        action={action}
        busy={busy}
        workingAction={workingAction}
        onDecision={(value, apply) => void decide(value, apply)}
      />
    );
  }

  return (
    <div className="assistant-dock">
      {open && (
        <section
          className="assistant-panel"
          role="dialog"
          aria-label="Agent Smith"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              close();
            }
          }}
        >
          <header className="assistant-header">
            <div>
              <strong>Agent Smith</strong>
              <div className="assistant-subtitle">
                Your Agent Smith assistant
              </div>
            </div>
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              onClick={newConversation}
              disabled={busy || voiceActive || Boolean(workingAction)}
            >
              New chat
            </button>
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              aria-label="Close assistant"
              onClick={close}
            >
              ×
            </button>
          </header>
          <details className="assistant-settings">
            <summary>Model and tools</summary>
            <p>
              {model
                ? `${model.model} · ${model.region} · ${model.profile}${model.account ? ' · AWS ' + model.account : ''}`
                : 'Check this device’s model configuration.'}
            </p>
            <label>
              <input
                type="checkbox"
                checked={confirmAll}
                onChange={(event) => setConfirmAll(event.target.checked)}
              />{' '}
              Confirm every change
            </label>
            <p>
              Destructive, harness and external operations always need
              confirmation.
            </p>
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              disabled={toolsLoading || busy}
              onClick={() => void refreshTools(true)}
            >
              {toolsLoading ? 'Connecting tools…' : 'Refresh tools'}
            </button>
            <ul>
              {servers.map((server) => (
                <li key={server.key}>
                  <strong>{server.name}</strong>: {server.status}
                  {server.status !== 'ready' && (
                    <button
                      className="btn btn-secondary btn-sm"
                      type="button"
                      onClick={() => void connect(server)}
                    >
                      Connect
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {connection && (
              <p role="status">
                {connection.url ? (
                  <a
                    href={connection.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Authorize connection
                  </a>
                ) : (
                  connection.status
                )}{' '}
                · Refresh tools after connecting.
              </p>
            )}
          </details>
          {snapshot?.page && snapshot.page.total > 20 && (
            <nav
              className="assistant-pagination"
              aria-label="Conversation pages"
            >
              <span>
                Showing {snapshot.page.first}–{snapshot.page.last} of{' '}
                {snapshot.page.total}
              </span>
              <div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={
                    historyLoading ||
                    submission?.status === 'sending' ||
                    Boolean(workingAction) ||
                    !snapshot.page.before_id
                  }
                  onClick={() =>
                    changeHistory([...history, snapshot.page!.before_id])
                  }
                >
                  Older
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={
                    historyLoading ||
                    submission?.status === 'sending' ||
                    Boolean(workingAction) ||
                    history.length === 1
                  }
                  onClick={() => changeHistory(history.slice(0, -1))}
                >
                  Newer
                </button>
                {history.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={
                      historyLoading ||
                      submission?.status === 'sending' ||
                      Boolean(workingAction)
                    }
                    onClick={() => changeHistory([null])}
                  >
                    Latest
                  </button>
                )}
              </div>
            </nav>
          )}
          <TranscriptScroll
            key={beforeId ?? 'latest'}
            label="Assistant conversation"
            className="assistant-transcript"
            revision={`${snapshot?.page?.last}:${snapshot?.messages.length}:${snapshot?.turn?.status}:${snapshot?.actions.map((action) => action.status).join(',')}:${submission?.id}:${submission?.status}`}
            sentMessageId={sentRequest}
          >
            {!snapshot?.messages.length && !submission && (
              <p className="assistant-welcome">
                Ask me to organize Action Items, review proposals, manage Epics,
                update your harness, or create a chat.
              </p>
            )}
            {snapshot?.messages.map((message, index) => (
              <Fragment key={message.id ?? index}>
                {typeof message.data.content === 'string' &&
                  message.data.content &&
                  ['human', 'ai'].includes(message.type) &&
                  !message.data.tool_calls?.length &&
                  !message.data.content.startsWith(
                    'Confirmed MCP action receipt:',
                  ) && (
                    <MessageCard
                      author={message.type === 'human' ? 'user' : 'smith'}
                      authorLabel={
                        message.type === 'human' ? 'You' : 'Agent Smith'
                      }
                      body={message.data.content}
                    >
                      {message.type === 'ai' ? (
                        <div className="assistant-answer markdown-content">
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            skipHtml
                            components={{
                              img: ({ alt }) => <span>{alt || 'Image'}</span>,
                              a: ({ children, ...props }) => (
                                <a
                                  {...props}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {children}
                                </a>
                              ),
                            }}
                          >
                            {message.data.content}
                          </ReactMarkdown>
                        </div>
                      ) : undefined}
                    </MessageCard>
                  )}
                {actionsFor(message).map(renderAction)}
              </Fragment>
            ))}
            {submission && beforeId === null && (
              <MessageCard
                author="user"
                authorLabel="You"
                body={submission.body}
                metadata={
                  <small className="assistant-delivery" role="status">
                    {submission.status === 'sending'
                      ? 'Sending…'
                      : submission.status === 'failed'
                        ? 'Delivery unconfirmed'
                        : 'Sent'}
                  </small>
                }
              >
                {submission.body}
                {submission.status === 'failed' && (
                  <button
                    type="button"
                    className="btn btn-sm assistant-retry"
                    disabled={busy || Boolean(workingAction)}
                    onClick={() => void send(submission)}
                  >
                    Retry send
                  </button>
                )}
              </MessageCard>
            )}
            {currentActions.slice().reverse().map(renderAction)}
            {earlierActions.length > 0 && (
              <details className="assistant-earlier-actions">
                <summary>
                  Earlier action receipts ({earlierActions.length})
                </summary>
                {earlierActions.slice().reverse().map(renderAction)}
              </details>
            )}
            {busy && submission?.status !== 'sending' && (
              <p className="assistant-working" role="status">
                Agent Smith is working…
              </p>
            )}
            {snapshot?.turn?.error && (
              <p role="status">{snapshot.turn.error}</p>
            )}
          </TranscriptScroll>
          {error && (
            <div className="assistant-error" role="alert">
              {error}
            </div>
          )}
          <form
            className="assistant-composer"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            <label className="visually-hidden" htmlFor="smith-message">
              Message Agent Smith
            </label>
            <textarea
              className="input"
              id="smith-message"
              ref={inputRef}
              value={draft}
              maxLength={8000}
              placeholder="Message Agent Smith…"
              rows={3}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <div className="assistant-composer-actions">
              <DictationButton
                ref={dictationRef}
                value={draft}
                onChange={setDraft}
                onActiveChange={onActiveChange}
                disabled={busy}
              />
              {busy ? (
                <button
                  className="btn btn-danger btn-sm"
                  type="button"
                  disabled={submission?.status === 'sending'}
                  onClick={() => void stop()}
                >
                  Stop
                </button>
              ) : (
                <DictationSubmit
                  active={voiceActive}
                  className="btn btn-secondary btn-sm"
                  disabled={!draft.trim() || Boolean(workingAction)}
                />
              )}
            </div>
          </form>
        </section>
      )}
      {!open && (
        <button
          type="button"
          ref={launcher}
          className="assistant-launcher btn btn-secondary"
          aria-expanded={open}
          aria-label="Agent Smith"
          onClick={() => setOpen(true)}
        >
          ✦ Agent Smith
        </button>
      )}
    </div>
  );
}
