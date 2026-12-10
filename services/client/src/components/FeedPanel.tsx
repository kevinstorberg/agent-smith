import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './feedPanel.css';

const MIN_HEIGHT = 320;
const MAX_HEIGHT = 1600;

export function FeedPanel({
  children,
  label,
  className = '',
}: {
  children: ReactNode;
  label: string;
  className?: string;
}) {
  const [mount] = useState(() => {
    const element = document.createElement('div');
    element.className = 'feed-panel-content';
    return element;
  });
  const inline = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const previousMode = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(640);

  useLayoutEffect(() => {
    const target = expanded ? dialog.current : inline.current;
    if (!target || !dialog.current)
      throw new Error('The feed view container is missing.');
    // A stable portal target preserves recording, focusable elements and transcript state.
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
    previousMode.current = expanded;
  }, [expanded, mount]);

  useLayoutEffect(() => {
    if (expanded || !panel.current || typeof ResizeObserver === 'undefined')
      return;
    const element = panel.current;
    const observer = new ResizeObserver(() => {
      if (element.closest('dialog[open]')) return;
      const measured = Math.round(element.getBoundingClientRect().height);
      if (measured >= MIN_HEIGHT && measured <= MAX_HEIGHT) setHeight(measured);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded]);

  useLayoutEffect(
    () => () => {
      mount.remove();
    },
    [mount],
  );

  function toggleView() {
    if (!expanded && panel.current) {
      const measured = Math.round(panel.current.getBoundingClientRect().height);
      if (measured >= MIN_HEIGHT && measured <= MAX_HEIGHT) setHeight(measured);
    }
    setExpanded((current) => !current);
  }

  return (
    <>
      <div className="feed-panel-host" ref={inline} />
      <dialog
        ref={dialog}
        className="feed-panel-dialog"
        aria-label={`${label} expanded view`}
        onCancel={(event) => {
          event.preventDefault();
          setExpanded(false);
        }}
        onClose={() => {
          if (dialog.current && !dialog.current.open) setExpanded(false);
        }}
      />
      {createPortal(
        <section
          ref={panel}
          aria-label={label}
          className={`chat-room feed-panel ${className}${expanded ? ' feed-panel-expanded' : ''}`}
          style={{ height: expanded ? '100%' : height }}
        >
          <div className="feed-panel-tools">
            {!expanded && (
              <label className="feed-panel-height">
                <span>Feed height</span>
                <input
                  type="range"
                  aria-label={`${label} height`}
                  min={MIN_HEIGHT}
                  max={MAX_HEIGHT}
                  step={20}
                  value={height}
                  onChange={(event) => setHeight(Number(event.target.value))}
                />
              </label>
            )}
            <button
              ref={toggle}
              type="button"
              className="btn"
              aria-expanded={expanded}
              onClick={toggleView}
            >
              {expanded ? 'Restore view' : 'Expand view'}
            </button>
          </div>
          {children}
        </section>,
        mount,
      )}
    </>
  );
}
