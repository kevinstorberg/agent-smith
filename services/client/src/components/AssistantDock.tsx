import { request as requestJSON } from '../api';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActionReceiptCard,
  type AssistantAction as Action,
} from './ActionReceiptCard';
import { DictationButton, type DictationHandle } from './DictationButton';
import { MessageCard } from './MessageCard';
import { TranscriptScroll } from './TranscriptScroll';
import './assistant.css';
import { usePageRefresh } from '../context/usePageRefresh';

type Snapshot = {
  id: string;
  messages: {
    type: string;
    data: { content: unknown; tool_calls?: { id: string }[] };
  }[];
  turn: { status: string; error: string | null } | null;
  actions: Action[];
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
  const [voiceActive, setVoiceActive] = useState(false);
  const [conversation, setConversation] = useState(savedConversation);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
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
  const textarea = useRef<HTMLTextAreaElement>(null);
  const dictation = useRef<DictationHandle>(null);
  const [sentRequest, setSentRequest] = useState<string | null>(null);
  const current = useRef({ conversation, busy });
  const generation = useRef(0);
  const submitting = useRef(false);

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
      setSnapshot(value);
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
    textarea.current?.focus();
    return () => {
      active = false;
    };
  }, [open, refreshTools]);

  useEffect(() => {
    if ((!open && !busy) || !conversation) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = generation.current;
      try {
        const value = await api<Snapshot>('/conversations/' + conversation);
        if (active && version === generation.current && !submitting.current)
          accept(value, true);
      } catch (cause) {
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
  }, [open, busy, conversation, accept]);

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
    setOpen(false);
    launcher.current?.focus();
  }

  async function send() {
    if (!draft.trim() || busy || workingAction || submitting.current) return;
    submitting.current = true;
    generation.current += 1;
    setError('');
    try {
      const body = (dictation.current?.snapshotAndStop() ?? draft).trim();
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
      if (request.current?.body !== body)
        request.current = { id: crypto.randomUUID(), body };
      const value = await api<Snapshot>('/conversations/' + id + '/send', {
        request_id: request.current.id,
        body,
        confirm_all: confirmAll,
      });
      accept(value);
      setSentRequest(request.current.id);
      setDraft((current) => (current.trim() === body ? '' : current));
      request.current = null;
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not send; check the conversation before retrying.',
      );
      setBusy(false);
    } finally {
      submitting.current = false;
    }
  }

  async function stop() {
    generation.current += 1;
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

  const linkedCalls = new Set(
    snapshot?.messages.flatMap(
      (message) => message.data.tool_calls?.map((call) => call.id) ?? [],
    ),
  );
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
          aria-label="Ask Smith"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              close();
            }
          }}
        >
          <header className="assistant-header">
            <div>
              <strong>Smith</strong>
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
          <TranscriptScroll
            label="Assistant conversation"
            className="assistant-transcript"
            revision={`${snapshot?.messages.length}:${snapshot?.turn?.status}:${snapshot?.actions.map((action) => action.status).join(',')}`}
            sentMessageId={sentRequest}
          >
            {!snapshot?.messages.length && (
              <p className="assistant-welcome">
                Ask me to organize Action Items, review proposals, manage Epics,
                update your harness, or create a chat.
              </p>
            )}
            {snapshot?.messages.map((message, index) => (
              <Fragment key={index}>
                {typeof message.data.content === 'string' &&
                  message.data.content &&
                  ['human', 'ai'].includes(message.type) &&
                  !message.data.content.startsWith(
                    'Confirmed MCP action receipt:',
                  ) && (
                    <MessageCard
                      author={message.type === 'human' ? 'user' : 'smith'}
                      body={message.data.content}
                    />
                  )}
                {snapshot.actions
                  .filter((action) =>
                    message.data.tool_calls?.some(
                      (call) => call.id === action.call_id,
                    ),
                  )
                  .map(renderAction)}
              </Fragment>
            ))}
            {snapshot?.actions
              .filter((action) => !linkedCalls.has(action.call_id ?? ''))
              .slice()
              .reverse()
              .map(renderAction)}
            {busy && <p role="status">Smith is working…</p>}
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
              Message Smith
            </label>
            <textarea
              className="input"
              id="smith-message"
              ref={textarea}
              value={draft}
              maxLength={8000}
              placeholder="Ask Smith…"
              rows={3}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <div className="assistant-composer-actions">
              <DictationButton
                ref={dictation}
                value={draft}
                onChange={setDraft}
                onActiveChange={(active) => {
                  setVoiceActive(active);
                  if (active && textarea.current) {
                    textarea.current.focus();
                    const end = textarea.current.value.length;
                    textarea.current.setSelectionRange(end, end);
                  }
                }}
                disabled={busy}
              />
              {busy ? (
                <button
                  className="btn btn-danger btn-sm"
                  type="button"
                  onClick={() => void stop()}
                >
                  Stop
                </button>
              ) : voiceActive ? (
                <span className="text-muted-sm">
                  Enter to send · Shift+Enter for a new line
                </span>
              ) : (
                <button
                  className="btn btn-secondary btn-sm"
                  type="submit"
                  disabled={!draft.trim() || Boolean(workingAction)}
                >
                  Send
                </button>
              )}
            </div>
          </form>
        </section>
      )}
      <button
        type="button"
        ref={launcher}
        className="assistant-launcher btn btn-secondary"
        aria-expanded={open}
        aria-label={open ? 'Hide Smith assistant' : 'Ask Smith'}
        onClick={() => (open ? close() : setOpen(true))}
      >
        ✦ {busy ? 'Smith is working…' : 'Ask Smith'}
      </button>
    </div>
  );
}
