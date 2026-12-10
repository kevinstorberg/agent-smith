import { useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import type { DictationHandle } from '../components/DictationButton';

export function useDictationComposer(
  value: string,
  onChange: (value: string) => void,
) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const dictationRef = useRef<DictationHandle>(null);
  const [active, setActive] = useState(false);

  function onActiveChange(recording: boolean) {
    setActive(recording);
    const input = inputRef.current;
    if (recording && input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key !== 'Enter' ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    const form = event.currentTarget.form;
    if (!form)
      throw new Error('A voice composer must belong to a submission form.');
    // Native required-field validation runs before React's submit handler.
    flushSync(() => onChange(getSnapshot()));
    form.requestSubmit();
  }

  function snapshotAndStop() {
    return dictationRef.current?.snapshotAndStop() ?? value;
  }

  function getSnapshot() {
    return (
      dictationRef.current?.getSnapshot() ?? inputRef.current?.value ?? value
    );
  }

  return {
    inputRef,
    dictationRef,
    active,
    onActiveChange,
    onKeyDown,
    snapshotAndStop,
    getSnapshot,
  };
}
