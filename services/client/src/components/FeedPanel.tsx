import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { FeedViewportContext } from '../context/FeedViewportContext';
import './feedPanel.css';

export function FeedPanel({
  children,
  label,
  className = '',
  viewportRef,
}: {
  children: ReactNode;
  label: string;
  className?: string;
  viewportRef?: RefObject<HTMLElement | null>;
}) {
  const [mount] = useState(() => {
    const element = document.createElement('div');
    element.className = 'feed-panel-content';
    return element;
  });
  const inline = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const previousMode = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const inlineScroll = useRef(0);
  const expandedScroll = useRef(0);
  const getViewport = useCallback(
    () =>
      expanded
        ? panel.current
        : (inline.current?.closest<HTMLElement>('#main-content') ??
          panel.current),
    [expanded],
  );
  useImperativeHandle(viewportRef, () => {
    const element = getViewport();
    if (!element) throw new Error('The feed viewport is not mounted.');
    return element;
  }, [getViewport]);

  useLayoutEffect(() => {
    const target = expanded ? dialog.current : inline.current;
    if (!target || !dialog.current)
      throw new Error('The feed view container is missing.');
    // A stable portal target preserves recording, focusable elements and transcript state.
    const pageViewport = inline.current?.closest<HTMLElement>('#main-content');
    const positions = [mount, ...mount.querySelectorAll<HTMLElement>('*')]
      .filter((element) => element.scrollTop || element.scrollLeft)
      .map((element) => ({
        element,
        top: element.scrollTop,
        left: element.scrollLeft,
      }));
    target.appendChild(mount);
    if (expanded) dialog.current.showModal();
    else if (dialog.current.open) dialog.current.close();
    if (expanded || previousMode.current)
      toggle.current?.focus({ preventScroll: true });
    for (const { element, top, left } of positions) {
      element.scrollTop = top;
      element.scrollLeft = left;
    }
    if (expanded && panel.current)
      panel.current.scrollTop = expandedScroll.current;
    else if (previousMode.current && pageViewport)
      pageViewport.scrollTop = inlineScroll.current;
    previousMode.current = expanded;
  }, [expanded, mount]);

  useLayoutEffect(
    () => () => {
      mount.remove();
    },
    [mount],
  );

  function toggleView() {
    if (!expanded && panel.current) {
      const page = inline.current?.closest<HTMLElement>('#main-content');
      if (page) {
        inlineScroll.current = page.scrollTop;
        expandedScroll.current = Math.max(
          0,
          page.getBoundingClientRect().top -
            panel.current.getBoundingClientRect().top,
        );
      }
    }
    setExpanded((current) => !current);
  }

  return (
    <>
      <div className="feed-panel-host" ref={inline} />
      <dialog
        ref={dialog}
        className="feed-panel-dialog"
        aria-label={`${label} full screen`}
        onCancel={(event) => {
          event.preventDefault();
          setExpanded(false);
        }}
        onClose={() => {
          if (dialog.current && !dialog.current.open) setExpanded(false);
        }}
      />
      {createPortal(
        <FeedViewportContext.Provider value={getViewport}>
          <button
            ref={toggle}
            type="button"
            className="btn feed-panel-toggle"
            aria-label={expanded ? 'Close full screen' : 'Full screen'}
            title={expanded ? 'Close full screen' : 'Full screen'}
            aria-expanded={expanded}
            onClick={toggleView}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path
                d={
                  expanded
                    ? 'M6 6l12 12M18 6L6 18'
                    : 'M8 3H3v5M16 3h5v5M21 16v5h-5M3 16v5h5'
                }
              />
            </svg>
          </button>
          <div
            ref={panel}
            role="region"
            tabIndex={0}
            aria-label={label}
            className={`chat-room feed-panel ${className}${expanded ? ' feed-panel-expanded' : ''}`}
          >
            {children}
          </div>
        </FeedViewportContext.Provider>,
        mount,
      )}
    </>
  );
}
