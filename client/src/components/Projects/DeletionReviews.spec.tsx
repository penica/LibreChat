import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import DeletionReviews from './DeletionReviews';

const mockQuery = jest.fn();
const mockMutate = jest.fn();
const mockReset = jest.fn();

jest.mock('~/data-provider', () => ({
  useWorkspaceDeletionReviewsQuery: (...args: unknown[]) => mockQuery(...args),
  useDecideWorkspaceDeletionMutation: () => ({ mutate: mockMutate, reset: mockReset }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => {
  const { createElement, forwardRef } = jest.requireActual<typeof import('react')>('react');
  return {
    Button: forwardRef<HTMLButtonElement, ComponentProps<'button'>>((props, ref) =>
      createElement('button', { ...props, ref }),
    ),
    OGDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    OGDialogContent: ({ children }: { children: ReactNode }) =>
      createElement('div', null, children),
    OGDialogDescription: ({ children }: { children: ReactNode }) =>
      createElement('p', null, children),
    OGDialogTitle: ({ children }: { children: ReactNode }) => createElement('h2', null, children),
  };
});

describe('workspace deletion reviews', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReturnValue({
      isSuccess: true,
      data: { reviews: [{ requestId: 'request', path: 'docs/notes', entries: 1 }] },
    });
  });

  function open() {
    render(<DeletionReviews projectId="p1" />);
    expect(mockQuery).toHaveBeenLastCalledWith('p1', false);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_pending_deletions' }));
    expect(mockQuery).toHaveBeenLastCalledWith('p1', true);
  }

  it('displays the exact target and requires a separate explicit confirmation', () => {
    open();
    expect(screen.getByText('docs/notes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_deletion_review' }));
    expect(mockMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_deletion_confirm' }));
    expect(mockMutate).toHaveBeenCalledWith(
      { requestId: 'request', approved: true },
      expect.any(Object),
    );
  });

  it('can cancel the confirmation without sending a decision', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_deletion_review' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    expect(mockMutate).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'com_ui_workspace_deletion_confirm' })).toBeNull();
  });

  it('sends an explicit denial for the selected request', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_deletion_deny' }));
    expect(mockMutate).toHaveBeenCalledWith(
      { requestId: 'request', approved: false },
      expect.any(Object),
    );
  });
});
