import { useState } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DictationButton } from '../DictationButton';
import {
  FakeSpeechRecognition,
  installSpeechRecognition,
} from '../../test-utils/FakeSpeechRecognition';

function Harness({
  disabled = false,
  maxLength = 8000,
}: {
  disabled?: boolean;
  maxLength?: number;
}) {
  const [value, setValue] = useState('Typed draft');
  const [active, setActive] = useState(false);
  return (
    <>
      <textarea
        aria-label="Draft"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <DictationButton
        value={value}
        onChange={setValue}
        onActiveChange={setActive}
        disabled={disabled}
        maxLength={maxLength}
      />
      <button disabled={active}>Post</button>
    </>
  );
}
const start = () =>
  fireEvent.click(screen.getByRole('button', { name: 'Start dictation' }));
const engine = () => FakeSpeechRecognition.instances.at(-1)!;
const draft = () => screen.getByRole('textbox', { name: 'Draft' });

beforeEach(() => installSpeechRecognition());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DictationButton', () => {
  it('starts only after an explicit click, and supports the prefixed API', () => {
    installSpeechRecognition(true);
    render(<Harness />);
    expect(FakeSpeechRecognition.instances).toHaveLength(0);
    start();
    expect(engine().start).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();
    act(() => engine().onstart?.());
    expect(screen.getByRole('status')).toHaveTextContent('Listening');
  });

  it.each(['unsupported', 'insecure'] as const)(
    'explains %s contexts without requesting a microphone',
    (mode) => {
      if (mode === 'unsupported') vi.stubGlobal('SpeechRecognition', undefined);
      else vi.stubGlobal('isSecureContext', false);
      render(<Harness />);
      expect(
        screen.getByRole('button', { name: 'Start dictation' }),
      ).toBeDisabled();
      expect(screen.getByText(/Voice typing is unavailable/)).toBeVisible();
      expect(FakeSpeechRecognition.instances).toHaveLength(0);
      expect(draft()).toHaveValue('Typed draft');
    },
  );

  it('writes interim words directly, commits final words once, and preserves later typing', () => {
    render(<Harness />);
    start();
    act(() => engine().result([['Hello', false]]));
    expect(draft()).toHaveValue('Typed draft Hello');
    expect(screen.queryByText('Hearing: Hello')).not.toBeInTheDocument();
    act(() => {
      engine().result([['Hello', true]]);
      engine().result([['Hello', true]]);
    });
    expect(draft()).toHaveValue('Typed draft Hello');
    fireEvent.change(draft(), { target: { value: 'Edited draft\n' } });
    act(() =>
      engine().result(
        [
          ['Hello', true],
          ['more words', true],
        ],
        1,
      ),
    );
    expect(draft()).toHaveValue('Edited draft\nmore words');
  });

  it('replaces shrinking hypotheses and different finals without duplicating text', () => {
    render(<Harness />);
    start();
    act(() => engine().result([['a very long hypothesis', false]]));
    act(() => engine().result([['short', false]]));
    expect(draft()).toHaveValue('Typed draft short');
    act(() =>
      engine().result([
        ['Corrected final', true],
        ['next guess', false],
      ]),
    );
    expect(draft()).toHaveValue('Typed draft Corrected final next guess');
    act(() =>
      engine().result(
        [
          ['Corrected final', true],
          ['next final', true],
        ],
        1,
      ),
    );
    expect(draft()).toHaveValue('Typed draft Corrected final next final');
  });

  it.each(['Manually corrected', ''])(
    'preserves a manual edit %j against late hypotheses and finals',
    (value) => {
      render(<Harness />);
      start();
      act(() => engine().result([['interim words', false]]));
      fireEvent.change(draft(), { target: { value } });
      act(() => engine().result([['late revision', false]]));
      act(() => engine().result([['late final', true]]));
      expect(draft()).toHaveValue(value);
      act(() =>
        engine().result(
          [
            ['late final', true],
            ['fresh words', false],
          ],
          1,
        ),
      );
      expect(draft()).toHaveValue(
        value ? value + ' fresh words' : 'fresh words',
      );
    },
  );

  it('accepts consecutive final callbacks before a render without overwriting words', () => {
    render(<Harness />);
    start();
    act(() => {
      engine().result([['First', true]]);
      engine().result(
        [
          ['First', true],
          ['second', true],
        ],
        1,
      );
    });
    expect(draft()).toHaveValue('Typed draft First second');
  });

  it('waits for final words after Stop and never treats a late start as a new session', () => {
    render(<Harness />);
    start();
    fireEvent.click(screen.getByRole('button', { name: 'Stop dictation' }));
    expect(engine().stop).toHaveBeenCalledOnce();
    act(() => engine().onstart?.());
    expect(screen.getByRole('status')).toHaveTextContent('Finishing');
    expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();
    act(() => {
      engine().result([['Final words', true]]);
      engine().onend?.();
    });
    expect(draft()).toHaveValue('Typed draft Final words');
    expect(screen.getByRole('button', { name: 'Post' })).toBeEnabled();
  });

  it.each(['not-allowed', 'audio-capture', 'network', 'no-speech'])(
    'preserves the draft after %s',
    (error) => {
      render(<Harness />);
      start();
      act(() => engine().onerror?.({ error }));
      expect(screen.getByRole('alert')).toBeVisible();
      expect(draft()).toHaveValue('Typed draft');
      expect(engine().abort).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'Post' })).toBeEnabled();
    },
  );

  it('keeps over-limit words available without truncating or changing the draft', () => {
    render(<Harness maxLength={12} />);
    start();
    act(() => engine().result([['Too many words', true]]));
    expect(draft()).toHaveValue('Typed draft');
    expect(screen.getByRole('alert')).toHaveTextContent('exceed 12 characters');
    expect(screen.getByText('Uninserted speech: Too many words')).toBeVisible();
    expect(engine().abort).toHaveBeenCalledOnce();
  });

  it('aborts when disabled and ignores saved callbacks from a disposed session', () => {
    const view = render(<Harness />);
    start();
    const late = engine().onresult!;
    view.rerender(<Harness disabled />);
    expect(engine().abort).toHaveBeenCalledOnce();
    act(() =>
      late({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: 'Late words' } }],
      }),
    );
    expect(draft()).toHaveValue('Typed draft');
  });

  it('aborts on unmount and when the page becomes hidden', () => {
    const view = render(<Harness />);
    start();
    const first = engine();
    view.unmount();
    expect(first.abort).toHaveBeenCalledOnce();
    render(<Harness />);
    start();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(engine().abort).toHaveBeenCalledOnce();
  });

  it('bounds permission waits, capture, and missing finalization without restarting', () => {
    vi.useFakeTimers();
    render(<Harness />);
    start();
    act(() => vi.advanceTimersByTime(20_000));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Microphone access took too long',
    );
    expect(engine().abort).toHaveBeenCalledOnce();
    start();
    act(() => engine().onstart?.());
    act(() => vi.advanceTimersByTime(120_000));
    expect(engine().stop).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(5_000));
    expect(engine().abort).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('too long to finish');
    expect(FakeSpeechRecognition.instances).toHaveLength(2);
    expect(draft()).toHaveValue('Typed draft');
  });

  it.each(['constructor', 'start', 'stop'])(
    'recovers from synchronous %s failures',
    (phase) => {
      if (phase === 'constructor') {
        vi.stubGlobal(
          'SpeechRecognition',
          class {
            constructor() {
              throw new Error('unavailable');
            }
          },
        );
      }
      render(<Harness />);
      start();
      if (phase === 'start') {
        act(() => engine().onend?.());
        vi.stubGlobal(
          'SpeechRecognition',
          class extends FakeSpeechRecognition {
            start = vi.fn(() => {
              throw new DOMException('busy', 'InvalidStateError');
            });
          },
        );
        fireEvent.change(draft(), { target: { value: 'Typed draft ' } });
        start();
      }
      if (phase === 'stop') {
        engine().stop.mockImplementation(() => {
          throw new DOMException('ended', 'InvalidStateError');
        });
        fireEvent.click(screen.getByRole('button', { name: 'Stop dictation' }));
      }
      expect(screen.getByRole('alert')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Post' })).toBeEnabled();
    },
  );
});
