import { fireEvent, render, screen } from '@testing-library/react';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { FeedPanel } from '../FeedPanel';

const showModal = Object.getOwnPropertyDescriptor(
  HTMLDialogElement.prototype,
  'showModal',
);
const close = Object.getOwnPropertyDescriptor(
  HTMLDialogElement.prototype,
  'close',
);
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});
afterAll(() => {
  for (const [name, descriptor] of [
    ['showModal', showModal],
    ['close', close],
  ] as const) {
    if (descriptor)
      Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
});

it('changes height and restores it without replacing the live composer', () => {
  render(
    <FeedPanel label="Test feed">
      <textarea aria-label="Draft" defaultValue="Unsent text" />
    </FeedPanel>,
  );
  const input = screen.getByRole('textbox', { name: 'Draft' });
  const panel = screen.getByRole('region', { name: 'Test feed' });
  fireEvent.change(screen.getByRole('slider', { name: 'Test feed height' }), {
    target: { value: '800' },
  });
  expect(panel).toHaveStyle({ height: '800px' });
  fireEvent.click(screen.getByRole('button', { name: 'Expand view' }));
  const dialog = screen.getByRole('dialog', {
    name: 'Test feed expanded view',
  });
  expect(dialog).toContainElement(input);
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(input);
  expect(input).toHaveValue('Unsent text');
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(input);
  expect(panel).toHaveStyle({ height: '800px' });
  expect(screen.getByRole('button', { name: 'Expand view' })).toHaveFocus();
});

it('does not submit its surrounding form when switching views', () => {
  const submit = vi.fn((event) => event.preventDefault());
  render(
    <form onSubmit={submit}>
      <FeedPanel label="Test feed">
        <p>History</p>
      </FeedPanel>
    </form>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Expand view' }));
  fireEvent.click(screen.getByRole('button', { name: 'Restore view' }));
  expect(submit).not.toHaveBeenCalled();
});

it('captures a native resize before the observer reports the new height', () => {
  render(
    <FeedPanel label="Test feed">
      <p>History</p>
    </FeedPanel>,
  );
  const panel = screen.getByRole('region', { name: 'Test feed' });
  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 600, 920),
  );
  panel.style.height = '920px';
  fireEvent.click(screen.getByRole('button', { name: 'Expand view' }));
  fireEvent.click(screen.getByRole('button', { name: 'Restore view' }));
  expect(panel).toHaveStyle({ height: '920px' });
});
