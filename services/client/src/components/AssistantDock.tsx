import { useCallback, useEffect, useRef, useState } from 'react';
import { DictationButton } from './DictationButton';
import { MessageCard } from './MessageCard';
import './assistant.css';

type Action = {
  id: string;
  name: string;
  status: string;
  arguments: Record<string, unknown>;
  result: string | null;
  expires_at: string;
};
type Snapshot = {
  id: string;
  messages: { type: string; data: { content: unknown } }[];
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

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch('/api/assistant' + path, {
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
    signal: AbortSignal.timeout(70000),
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(
      typeof result.detail === 'string'
        ? result.detail
        : 'The assistant request failed.',
    );
  return result as T;
}

function savedConversation(): string {
  try {
    return localStorage.getItem('smith-conversation') || '';
  } catch {
    return '';
  }
}

export function AssistantDock() {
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
  const transcript = useRef<HTMLDivElement>(null);
  const current = useRef({ conversation, busy });
  const generation = useRef(0);
  const submitting = useRef(false);

  useEffect(() => {
    current.current = { conversation, busy };
  }, [conversation, busy]);

  const accept = useCallback((value: Snapshot) => {
    setSnapshot(value);
    setBusy(value.turn?.status === 'running');
  }, []);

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
          accept(value);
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

  useEffect(() => {
    const element = transcript.current;
    if (
      element &&
      element.scrollHeight - element.scrollTop - element.clientHeight < 200
    )
      element.scrollTop = element.scrollHeight;
  }, [snapshot]);

  function close() {
    setOpen(false);
    launcher.current?.focus();
  }

  async function send() {
    const body = draft.trim();
    if (!body || busy || voiceActive || workingAction || submitting.current)
      return;
    submitting.current = true;
    generation.current += 1;
    setError('');
    setBusy(true);
    try {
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
      setDraft('');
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
          <div
            className="assistant-transcript"
            ref={transcript}
            tabIndex={0}
            aria-label="Assistant conversation"
          >
            {!snapshot?.messages.length && (
              <p className="assistant-welcome">
                Ask me to organize Action Items, review proposals, manage Epics,
                update your harness, or create a chat.
              </p>
            )}
            {snapshot?.messages.map((message, index) =>
              typeof message.data.content === 'string' &&
              message.data.content &&
              ['human', 'ai'].includes(message.type) &&
              !message.data.content.startsWith(
                'Confirmed MCP action receipt:',
              ) ? (
                <MessageCard
                  key={index}
                  author={message.type === 'human' ? 'user' : 'smith'}
                  body={message.data.content}
                />
              ) : null,
            )}
            {snapshot?.actions
              .slice()
              .reverse()
              .map((action) => (
                <article key={action.id} className="assistant-action">
                  <strong>{action.name}</strong>
                  <p>
                    {action.status === 'pending'
                      ? 'Review this change before applying it.'
                      : action.status}
                  </p>
                  <details open={action.status === 'pending'}>
                    <summary>Details</summary>
                    <pre>{JSON.stringify(action.arguments, null, 2)}</pre>
                    {action.result && <pre>{action.result}</pre>}
                  </details>
                  {action.status === 'pending' && (
                    <>
                      <small>
                        Expires{' '}
                        {new Date(action.expires_at).toLocaleTimeString()}
                      </small>
                      <div className="assistant-action-buttons">
                        <button
                          className="btn btn-secondary btn-sm"
                          type="button"
                          disabled={busy || Boolean(workingAction)}
                          onClick={() => void decide(action, true)}
                        >
                          Apply
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          type="button"
                          disabled={Boolean(workingAction)}
                          onClick={() => void decide(action, false)}
                        >
                          Cancel
                        </button>
                      </div>
                    </>
                  )}
                </article>
              ))}
            {busy && <p role="status">Smith is working…</p>}
            {snapshot?.turn?.error && (
              <p role="status">{snapshot.turn.error}</p>
            )}
          </div>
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
                value={draft}
                onChange={setDraft}
                onActiveChange={setVoiceActive}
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
              ) : (
                <button
                  className="btn btn-secondary btn-sm"
                  type="submit"
                  disabled={
                    !draft.trim() || voiceActive || Boolean(workingAction)
                  }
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
