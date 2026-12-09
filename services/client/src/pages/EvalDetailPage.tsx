import { useCallback, useState } from 'react';
import { useParams, useNavigate } from 'react-router';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api } from '../api';
import { CopyButton } from '../components/CopyButton';
import { usePageLifetime } from '../hooks/usePageLifetime';
import { useApiRead } from '../hooks/useApiRead';
import { usePolling } from '../hooks/usePolling';

type Tab = 'overview' | 'output' | 'raw';

export function EvalDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const isCurrent = usePageLifetime();
  const readRun = useCallback(() => api.evals.get(Number(id)), [id]);
  const read = useApiRead(readRun, { enabled: Boolean(id) });
  const run = read.data;
  const [tab, setTab] = useState<Tab>('overview');

  usePolling(() => read.refresh({ showLoading: false }), {
    intervalMs: null,
    enabled: Boolean(id),
  });

  const readError = read.error && (
    <div role="alert">
      Could not refresh this result: {read.error}{' '}
      <button
        className="btn"
        disabled={read.loading}
        onClick={() => void read.refresh({ showLoading: false })}
      >
        Retry
      </button>
    </div>
  );
  if (!run) return readError || <div className="loading">Loading...</div>;

  const results = run.results ?? [];
  const avgScore = results.length
    ? results.reduce((sum, r) => sum + r.score, 0) / results.length
    : 0;
  const passCount = results.filter((r) => r.score >= run.threshold).length;
  const failCount = results.length - passCount;

  return (
    <div>
      {readError}
      <div
        style={{
          marginBottom: 24,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <a
          onClick={() => navigate('/evals')}
          style={{
            color: 'var(--text-muted)',
            cursor: 'pointer',
            fontSize: 13,
          }}
        >
          &larr; Back to Results
        </a>
        <button
          className="btn btn-danger"
          onClick={() => {
            if (confirm(`Delete eval run #${run.id}?`)) {
              api.evals.remove(run.id).then(() => {
                if (isCurrent()) navigate('/evals');
              });
            }
          }}
        >
          Delete
        </button>
      </div>

      <h2 className="page-title" style={{ marginBottom: 8 }}>
        {run.scenario}
      </h2>
      <p style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 20 }}>
        {new Date(run.timestamp).toLocaleString()}
      </p>

      <div className="flex-wrap" style={{ marginBottom: 24 }}>
        <span className="tag">
          {run.eval_type}
          {run.subcategory ? ` / ${run.subcategory}` : ''}
        </span>
        <span className="tag">model: {run.test_model}</span>
        <span className="tag">judge: {run.judge_model}</span>
        <span className="tag">threshold: {run.threshold}</span>
        {run.eval_suite_id && (
          <span
            className="tag"
            style={{ cursor: 'pointer', textDecoration: 'underline' }}
            onClick={() => navigate(`/eval-configs/${run.eval_suite_id}`)}
          >
            eval config &rarr;
          </span>
        )}
      </div>

      <div className="sub-tabs" style={{ marginBottom: 24 }}>
        <button
          className={tab === 'overview' ? 'active' : ''}
          aria-pressed={tab === 'overview'}
          onClick={() => setTab('overview')}
        >
          Overview
        </button>
        <button
          className={tab === 'output' ? 'active' : ''}
          aria-pressed={tab === 'output'}
          onClick={() => setTab('output')}
        >
          Agent Output
        </button>
        <button
          className={tab === 'raw' ? 'active' : ''}
          aria-pressed={tab === 'raw'}
          onClick={() => setTab('raw')}
        >
          Raw JSON
        </button>
      </div>

      {tab === 'overview' && (
        <>
          <div
            className="card"
            style={{
              marginBottom: 24,
              display: 'flex',
              gap: 32,
              alignItems: 'center',
            }}
          >
            <div style={{ textAlign: 'center' }}>
              <div
                style={{
                  fontSize: 32,
                  fontWeight: 700,
                  color:
                    avgScore >= run.threshold
                      ? 'var(--success)'
                      : 'var(--highlight)',
                }}
              >
                {avgScore.toFixed(2)}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Average Score
              </div>
            </div>
            <div style={{ textAlign: 'center' }}>
              <div
                style={{
                  fontSize: 32,
                  fontWeight: 700,
                  color: 'var(--success)',
                }}
              >
                {passCount}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Passed
              </div>
            </div>
            <div style={{ textAlign: 'center' }}>
              <div
                style={{
                  fontSize: 32,
                  fontWeight: 700,
                  color:
                    failCount > 0 ? 'var(--highlight)' : 'var(--text-muted)',
                }}
              >
                {failCount}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Failed
              </div>
            </div>
          </div>

          <h3 className="section-title" style={{ marginBottom: 12 }}>
            Results
          </h3>
          {results.map((r) => (
            <div
              key={r.rule}
              className="card"
              style={{ marginBottom: 12, position: 'relative' }}
            >
              <CopyButton
                text={r.reason}
                style={{ position: 'absolute', top: 12, right: 12 }}
              />
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  marginBottom: 8,
                }}
              >
                <span
                  className={`score-badge ${r.score >= run.threshold ? 'pass' : 'fail'}`}
                  style={{ fontSize: 16, fontWeight: 600 }}
                >
                  {r.score.toFixed(2)}
                </span>
                <span style={{ fontSize: 15, fontWeight: 500 }}>{r.rule}</span>
              </div>
              <p
                style={{
                  color: 'var(--text-muted)',
                  fontSize: 13,
                  lineHeight: 1.6,
                  margin: 0,
                  paddingRight: 60,
                }}
              >
                {r.reason}
              </p>
            </div>
          ))}
        </>
      )}

      {tab === 'output' && (
        <div style={{ position: 'relative' }}>
          <CopyButton
            text={run.output}
            style={{ position: 'absolute', top: 12, right: 12, zIndex: 1 }}
          />
          <div
            className="card markdown-content"
            style={{ fontSize: 13, lineHeight: 1.7 }}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {run.output}
            </ReactMarkdown>
          </div>
        </div>
      )}

      {tab === 'raw' && (
        <div style={{ position: 'relative' }}>
          <CopyButton
            text={JSON.stringify(run, null, 2)}
            style={{ position: 'absolute', top: 12, right: 12, zIndex: 1 }}
          />
          <pre
            className="card"
            style={{
              fontSize: 12,
              lineHeight: 1.5,
              fontFamily: 'var(--mono)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              overflow: 'auto',
            }}
          >
            {JSON.stringify(run, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
