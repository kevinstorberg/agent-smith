import {
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { FeedViewportContext } from '../context/FeedViewportContext';

export function TranscriptScroll({
  children,
  revision,
  sentMessageId = null,
  label,
  className = '',
  viewportRef,
}: {
  children: ReactNode;
  revision: string | number;
  sentMessageId?: string | number | null;
  label: string;
  className?: string;
  viewportRef?: RefObject<HTMLElement | null>;
}) {
  const transcript = useRef<HTMLDivElement>(null);
  const feedViewport = useContext(FeedViewportContext);
  const getViewport = useCallback(
    () => feedViewport?.() ?? transcript.current,
    [feedViewport],
  );
  useImperativeHandle(viewportRef, () => {
    const element = getViewport();
    if (!element) throw new Error('The transcript viewport is not mounted.');
    return element;
  }, [getViewport]);
  const handledSend = useRef<string | number | null>(null);
  const displayed = useRef<string | number | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  useLayoutEffect(() => {
    const element = getViewport();
    const changed =
      displayed.current === null || displayed.current !== revision;
    displayed.current = revision;
    const sent =
      sentMessageId !== null && sentMessageId !== handledSend.current;
    if (sent) handledSend.current = sentMessageId;
    if (element && ((changed && atBottom) || sent)) {
      element.scrollTop = element.scrollHeight;
      if (sent) setAtBottom(true);
    }
  }, [revision, sentMessageId, atBottom, getViewport]);

  useLayoutEffect(() => {
    const element = getViewport();
    if (!element) return;
    const update = () =>
      setAtBottom(
        element.scrollHeight - element.scrollTop - element.clientHeight <= 80,
      );
    element.addEventListener('scroll', update);
    return () => element.removeEventListener('scroll', update);
  }, [getViewport]);

  function jumpToLatest() {
    const element = getViewport();
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    setAtBottom(true);
    element.focus({ preventScroll: true });
  }

  return (
    <div className="chat-transcript-area">
      <div
        className={`chat-transcript ${className}`}
        role="region"
        aria-label={label}
        tabIndex={0}
        ref={transcript}
      >
        {children}
      </div>
      {!atBottom && (
        <button type="button" className="btn chat-jump" onClick={jumpToLatest}>
          Jump to latest
        </button>
      )}
    </div>
  );
}
