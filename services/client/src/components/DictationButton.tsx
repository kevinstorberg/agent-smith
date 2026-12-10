import {
  useCallback,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react';
import './dictation.css';
import { COMPOSER_MAX_LENGTH } from '../constants';
import type { SpeechRecognitionClient } from '../types/speechRecognition';
import { DictationDraft } from '../utils/dictationDraft';

export type DictationHandle = {
  getSnapshot: () => string;
  snapshotAndStop: () => string;
};

type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionClient;
  webkitSpeechRecognition?: new () => SpeechRecognitionClient;
};
type Status = 'idle' | 'starting' | 'listening' | 'stopping';

const ERRORS: Record<string, string> = {
  'not-allowed':
    'Microphone access was denied. Allow it in your browser settings, then try again.',
  'service-not-allowed':
    'Voice typing is blocked by your browser. Check its speech and microphone settings.',
  'audio-capture': 'No microphone is available. Connect one and try again.',
  network:
    'The speech service could not connect. Check your connection and try again.',
  'no-speech': 'No speech was detected. Try again when you are ready.',
  'language-not-supported':
    'Your browser does not support voice typing in this language.',
};

export function DictationButton({
  ref,
  value,
  onChange,
  onActiveChange,
  disabled = false,
  maxLength = COMPOSER_MAX_LENGTH,
}: {
  ref?: Ref<DictationHandle>;
  value: string;
  onChange: (value: string) => void;
  onActiveChange: (active: boolean) => void;
  disabled?: boolean;
  maxLength?: number;
}) {
  const Constructor =
    (window as SpeechWindow).SpeechRecognition ??
    (window as SpeechWindow).webkitSpeechRecognition;
  const supported = Boolean(Constructor) && window.isSecureContext !== false;
  const description = useId();
  const [status, setStatus] = useState<Status>('idle');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const session = useRef<SpeechRecognitionClient | null>(null);
  const speech = useRef<DictationDraft | null>(null);
  const stopping = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef({
    value,
    onChange,
    onActiveChange,
    disabled,
    maxLength,
  });
  useLayoutEffect(() => {
    speech.current?.edit(value);
    latest.current = { value, onChange, onActiveChange, disabled, maxLength };
  }, [value, onChange, onActiveChange, disabled, maxLength]);

  const finish = useCallback(
    (recognition: SpeechRecognitionClient, abort: boolean) => {
      if (session.current !== recognition) return;
      session.current = null;
      stopping.current = false;
      clearTimeout(timer.current);
      recognition.onstart =
        recognition.onresult =
        recognition.onerror =
        recognition.onend =
          null;
      setStatus('idle');
      latest.current.onActiveChange(false);
      if (abort) recognition.abort();
    },
    [],
  );

  useImperativeHandle(
    ref,
    () => ({
      getSnapshot() {
        return latest.current.value;
      },
      snapshotAndStop() {
        const snapshot = latest.current.value;
        if (session.current) finish(session.current, true);
        return snapshot;
      },
    }),
    [finish],
  );

  const stop = useCallback(
    (recognition: SpeechRecognitionClient) => {
      if (session.current !== recognition || stopping.current) return;
      stopping.current = true;
      setStatus('stopping');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        if (session.current !== recognition) return;
        finish(recognition, true);
        setError(
          'Voice typing took too long to finish. Your existing draft is saved; try again.',
        );
      }, 5_000);
      try {
        recognition.stop();
      } catch {
        finish(recognition, true);
        setError(
          'Voice typing could not finish. Your existing draft is saved; try again.',
        );
      }
    },
    [finish],
  );

  useLayoutEffect(() => {
    if (disabled && session.current) {
      finish(session.current, true);
      setPreview('');
    }
  }, [disabled, finish]);

  useLayoutEffect(() => {
    function leave() {
      const recognition = session.current;
      if (!recognition) return;
      finish(recognition, true);
      setPreview('');
    }
    function visibility() {
      if (document.hidden) leave();
    }
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [finish]);

  function start() {
    if (
      !Constructor ||
      !supported ||
      latest.current.disabled ||
      session.current
    )
      return;
    setError('');
    setPreview('');
    let recognition: SpeechRecognitionClient;
    try {
      recognition = new Constructor();
    } catch {
      setError(
        'Voice typing could not start. Check your browser microphone settings.',
      );
      return;
    }
    session.current = recognition;
    const speechDraft = new DictationDraft(latest.current.value);
    speech.current = speechDraft;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang =
      navigator.language || document.documentElement.lang || 'en-US';
    recognition.onstart = () => {
      if (session.current !== recognition || stopping.current) return;
      clearTimeout(timer.current);
      setStatus('listening');
      timer.current = setTimeout(() => stop(recognition), 120_000);
    };
    recognition.onresult = (event) => {
      if (session.current !== recognition || latest.current.disabled) return;
      const result = speechDraft.update(event, latest.current.maxLength);
      if ('overflow' in result) {
        setPreview(result.overflow);
        setError(
          `Voice text would exceed ${latest.current.maxLength.toLocaleString()} characters. Shorten your draft; the uninserted speech is shown below.`,
        );
        finish(recognition, true);
        return;
      }
      latest.current.value = result.value;
      latest.current.onChange(result.value);
    };
    recognition.onerror = (event) => {
      if (session.current !== recognition) return;
      finish(recognition, true);
      setPreview('');
      setError(
        ERRORS[event.error] ??
          'Voice typing stopped unexpectedly. Your existing draft is saved; try again.',
      );
    };
    recognition.onend = () => {
      if (session.current !== recognition) return;
      finish(recognition, false);
      setPreview('');
    };
    setStatus('starting');
    latest.current.onActiveChange(true);
    timer.current = setTimeout(() => {
      if (session.current !== recognition) return;
      finish(recognition, true);
      setError(
        'Microphone access took too long. Check your browser permissions and try again.',
      );
    }, 20_000);
    try {
      recognition.start();
    } catch {
      finish(recognition, true);
      setError(
        'Voice typing could not start. Check your browser microphone settings.',
      );
    }
  }

  const active = status !== 'idle';
  return (
    <div className="dictation-control">
      <button
        type="button"
        className={`btn${active ? ' btn-danger' : ''}`}
        aria-label={active ? 'Stop dictation' : 'Start dictation'}
        aria-pressed={active}
        aria-describedby={description}
        disabled={disabled || !supported || status === 'stopping'}
        onClick={() => {
          if (session.current) stop(session.current);
          else start();
        }}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <rect x="9" y="2" width="6" height="12" rx="3" />
          <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8" />
        </svg>
        {status === 'stopping' ? 'Finishing…' : active ? 'Stop' : 'Dictate'}
      </button>
      <span id={description} className="text-muted-sm">
        {supported
          ? "Your browser's speech service may process audio online."
          : window.isSecureContext === false
            ? 'Voice typing is unavailable on an insecure connection. Use HTTPS or localhost.'
            : 'Voice typing is unavailable here; try Chrome, Safari, or your device’s dictation.'}
      </span>
      {active && (
        <p className="dictation-feedback" role="status">
          {status === 'starting'
            ? 'Waiting for microphone permission…'
            : status === 'stopping'
              ? 'Finishing voice input…'
              : 'Listening… Words appear in your draft; stops after two minutes.'}
        </p>
      )}
      {error && (
        <p className="dictation-feedback" role="alert">
          {error}
        </p>
      )}
      {preview && (
        <p className="dictation-feedback">Uninserted speech: {preview}</p>
      )}
    </div>
  );
}
