import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ActionReceiptCard, type AssistantAction } from '../ActionReceiptCard';

afterEach(cleanup);
const action: AssistantAction = {
  id: 'receipt',
  name: 'action-items: action_item_update',
  status: 'failed',
  arguments: {},
  expires_at: '2099-01-01T00:00:00Z',
  result: JSON.stringify({
    not_applied: true,
    message:
      'No change was applied. Read the current item before correcting the request.',
  }),
};

it('shows a proven failure explanation without opening raw tool details', () => {
  render(
    <ActionReceiptCard
      action={action}
      busy={false}
      workingAction=""
      onDecision={vi.fn()}
    />,
  );
  expect(screen.getByText('Not applied')).toBeVisible();
  expect(
    screen.getByText(
      'No change was applied. Read the current item before correcting the request.',
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole('button', { name: /retry|apply/i }),
  ).not.toBeInTheDocument();
});

it('does not claim a historical generic failure rolled back', () => {
  render(
    <ActionReceiptCard
      action={{ ...action, result: 'Historical failure' }}
      busy={false}
      workingAction=""
      onDecision={vi.fn()}
    />,
  );
  expect(screen.getByText('Failed')).toBeVisible();
  expect(screen.queryByText('Not applied')).not.toBeInTheDocument();
});

it('explains uncertainty without presenting a blind retry', () => {
  render(
    <ActionReceiptCard
      action={{
        ...action,
        status: 'uncertain',
        result: JSON.stringify({
          message:
            'Inspect the saved receipt and current item before another change.',
        }),
      }}
      busy={false}
      workingAction=""
      onDecision={vi.fn()}
    />,
  );
  expect(screen.getByText('Outcome unconfirmed')).toBeVisible();
  expect(
    screen.getByText(
      'Inspect the saved receipt and current item before another change.',
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole('button', { name: /retry|apply/i }),
  ).not.toBeInTheDocument();
});
