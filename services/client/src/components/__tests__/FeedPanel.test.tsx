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

it('opens a full-screen modal without replacing the live composer', () => {
  render(
    <FeedPanel label="Test feed">
      <textarea aria-label="Draft" defaultValue="Unsent text" />
    </FeedPanel>,
  );
  const input = screen.getByRole('textbox', { name: 'Draft' });
  const panel = screen.getByRole('region', { name: 'Test feed' });
  expect(screen.queryByRole('slider')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
  const dialog = screen.getByRole('dialog', {
    name: 'Test feed full screen',
  });
  expect(dialog).toContainElement(input);
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(input);
  expect(input).toHaveValue('Unsent text');
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(input);
  expect(panel.style.height).toBe('');
  expect(screen.getByRole('button', { name: 'Full screen' })).toHaveFocus();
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
  fireEvent.click(screen.getByRole('button', { name: 'Full screen' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close full screen' }));
  expect(submit).not.toHaveBeenCalled();
});
