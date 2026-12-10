import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ConfigForm } from '../ConfigForm';

vi.mock('../../hooks/useAssignableAgents', () => ({
  useAssignableAgents: () => ({
    agents: ['claude', 'codex', 'gemini'],
    virtual_agents: ['opinion'],
  }),
}));

function defaultProps(overrides = {}) {
  return {
    device: '*',
    repo: '*',
    agents: ['claude'],
    subagents: [],
    enabled: true,
    exclude: false,
    saving: false,
    onDeviceChange: vi.fn(),
    onRepoChange: vi.fn(),
    onAgentsChange: vi.fn(),
    onSubagentsChange: vi.fn(),
    onEnabledChange: vi.fn(),
    onExcludeChange: vi.fn(),
    onSave: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  };
}

describe('ConfigForm', () => {
  it('can validate job repository names while preserving harness path validation by default', () => {
    render(
      <ConfigForm
        {...defaultProps({ repo: 'project-name', repoValidation: () => null })}
      />,
    );
    expect(
      screen.queryByText('Must be * or an absolute path'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
  it('supports device permissions without agent or subagent controls', () => {
    render(
      <ConfigForm
        {...defaultProps({
          agents: undefined,
          subagents: undefined,
          onAgentsChange: undefined,
          onSubagentsChange: undefined,
        })}
      />,
    );
    expect(screen.getByLabelText('Device')).toBeInTheDocument();
    expect(screen.getByLabelText('Repository')).toBeInTheDocument();
    expect(
      screen.queryByRole('group', { name: 'Agents' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('group', { name: 'Subagents (optional)' }),
    ).not.toBeInTheDocument();
  });
  it('keeps deployment mode choices independent across two configurations', () => {
    function Configuration({ title }: { title: string }) {
      const [exclude, setExclude] = useState(false);
      return (
        <ConfigForm
          {...defaultProps({ title, exclude, onExcludeChange: setExclude })}
        />
      );
    }
    render(
      <>
        <Configuration title="First configuration" />
        <Configuration title="Second configuration" />
      </>,
    );
    const first = within(
      screen.getByRole('group', { name: 'First configuration' }),
    );
    const second = within(
      screen.getByRole('group', { name: 'Second configuration' }),
    );
    fireEvent.click(second.getByRole('radio', { name: 'Exclude' }));
    expect(first.getByRole('radio', { name: 'Include' })).toBeChecked();
    expect(second.getByRole('radio', { name: 'Exclude' })).toBeChecked();
  });

  it('connects the repository label and validation message to its input', () => {
    render(<ConfigForm {...defaultProps({ repo: 'bad/path' })} />);
    expect(
      screen.getByRole('textbox', { name: 'Repository' }),
    ).toHaveAccessibleDescription('Must be * or an absolute path');
  });

  it('renders title when provided', () => {
    render(<ConfigForm {...defaultProps({ title: 'Edit Config' })} />);
    expect(screen.getByText('Edit Config')).toBeInTheDocument();
  });

  it('shows validation error for invalid repo', () => {
    render(<ConfigForm {...defaultProps({ repo: 'bad/path' })} />);
    expect(screen.getByText(/absolute path/)).toBeInTheDocument();
  });

  it('does not show validation error for valid repo', () => {
    render(<ConfigForm {...defaultProps({ repo: '/valid/path' })} />);
    expect(screen.queryByText(/absolute path/)).toBeNull();
  });

  it('disables save when saving', () => {
    render(<ConfigForm {...defaultProps({ saving: true })} />);
    expect(screen.getByText('Saving...')).toBeDisabled();
  });

  it('disables save when repo is invalid', () => {
    render(<ConfigForm {...defaultProps({ repo: 'invalid' })} />);
    expect(screen.getByText('Save')).toBeDisabled();
  });

  it('renders virtual agents with a graph marker', () => {
    render(<ConfigForm {...defaultProps()} />);
    expect(screen.getByLabelText(/opinion/)).toBeInTheDocument();
    expect(screen.getByText('(graph)')).toBeInTheDocument();
  });

  it('calls onAgentsChange when virtual agent checkbox toggled', () => {
    const onAgentsChange = vi.fn();
    render(
      <ConfigForm {...defaultProps({ agents: ['claude'], onAgentsChange })} />,
    );
    fireEvent.click(screen.getByLabelText(/opinion/));
    expect(onAgentsChange).toHaveBeenCalledWith(['claude', 'opinion']);
  });

  it('calls onAgentsChange when agent checkbox toggled', () => {
    const onAgentsChange = vi.fn();
    render(
      <ConfigForm {...defaultProps({ agents: ['claude'], onAgentsChange })} />,
    );
    const codexCheckboxes = screen.getAllByLabelText('codex');
    fireEvent.click(codexCheckboxes[0]); // First one is in Agents section
    expect(onAgentsChange).toHaveBeenCalledWith(['claude', 'codex']);
  });

  it('calls onCancel when cancel clicked', () => {
    const onCancel = vi.fn();
    render(<ConfigForm {...defaultProps({ onCancel })} />);
    fireEvent.click(screen.getByText('Cancel'));
    expect(onCancel).toHaveBeenCalled();
  });

  it('uses custom submitLabel', () => {
    render(<ConfigForm {...defaultProps({ submitLabel: 'Create' })} />);
    expect(screen.getByText('Create')).toBeInTheDocument();
  });

  it('calls onSubagentsChange when subagent checkbox toggled', () => {
    const onSubagentsChange = vi.fn();
    render(
      <ConfigForm {...defaultProps({ subagents: [], onSubagentsChange })} />,
    );
    const codexCheckboxes = screen.getAllByLabelText('codex');
    fireEvent.click(codexCheckboxes[1]); // Second one is in Subagents section
    expect(onSubagentsChange).toHaveBeenCalledWith(['codex']);
  });
});
