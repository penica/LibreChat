import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import ProjectFolder from './ProjectFolder';

const mockMutate = jest.fn();
const mockRefetch = jest.fn();
const mockReset = jest.fn();
const mockQuery = jest.fn();
const mockAttach = jest.fn();

jest.mock('~/data-provider', () => ({
  useWorkspaceMembersQuery: () => ({}),
  useInviteWorkspaceMemberMutation: () => ({}),
  useRevokeWorkspaceMemberMutation: () => ({}),
  useWorkspaceDeletionReviewsQuery: () => ({ data: undefined }),
  useDecideWorkspaceDeletionMutation: () => ({}),
  useProjectWorkspaceQuery: (...args: unknown[]) => mockQuery(...args),
  useAttachProjectWorkspaceMutation: (...args: unknown[]) => mockAttach(...args),
}));

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => {
  const { createElement, forwardRef } = jest.requireActual<typeof import('react')>('react');
  return {
    Button: forwardRef<HTMLButtonElement, ComponentProps<'button'>>((props, ref) =>
      createElement('button', { ...props, ref }),
    ),
    Input: (props: ComponentProps<'input'>) => createElement('input', props),
    Label: (props: ComponentProps<'label'>) => createElement('label', props),
    Spinner: () => createElement('span'),
    OGDialog: () => null,
    OGDialogContent: () => null,
    OGDialogDescription: () => null,
    OGDialogTitle: () => null,
  };
});

describe('ProjectFolder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReturnValue({ isSuccess: true, data: { workspace: null }, refetch: mockRefetch });
    mockAttach.mockReturnValue({ mutate: mockMutate, reset: mockReset });
  });

  it('submits the relative folder to the selected project', () => {
    render(<ProjectFolder projectId="p1" />);
    const button = screen.getByRole('button', { name: 'com_ui_project_workspace_attach' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('com_ui_project_workspace_path'), {
      target: { value: ' docs/notes ' },
    });
    fireEvent.click(button);
    expect(mockQuery).toHaveBeenCalledWith('p1');
    expect(mockAttach).toHaveBeenCalledWith('p1');
    expect(mockMutate).toHaveBeenCalledWith('docs/notes');
  });

  it('shows the saved workspace instead of a second attachment form', () => {
    mockQuery.mockReturnValue({ data: { workspace: { path: 'docs/notes', origin: 'linked' } } });
    render(<ProjectFolder projectId="p1" />);
    expect(screen.getByText('docs/notes')).toBeTruthy();
    expect(screen.queryByLabelText('com_ui_project_workspace_path')).toBeNull();
  });

  it('lets collaborators review their requests without showing membership controls', () => {
    mockQuery.mockReturnValue({ data: { workspace: { path: 'docs/notes', origin: 'linked' } } });
    render(<ProjectFolder projectId="p1" collaborator />);
    expect(screen.getByText('docs/notes')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'com_ui_workspace_pending_deletions' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'com_ui_workspace_collaborators' })).toBeNull();
  });

  it('offers retry when workspace lookup fails', () => {
    mockQuery.mockReturnValue({ isError: true, refetch: mockRefetch });
    render(<ProjectFolder projectId="p1" />);
    expect(screen.getByRole('alert').textContent).toBe('com_ui_project_workspace_load_error');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('shows an attachment error and clears it when the path changes', () => {
    mockAttach.mockReturnValue({ isError: true, reset: mockReset });
    render(<ProjectFolder projectId="p1" />);
    expect(screen.getByRole('alert').textContent).toBe('com_ui_project_workspace_attach_error');
    fireEvent.change(screen.getByLabelText('com_ui_project_workspace_path'), {
      target: { value: 'another-path' },
    });
    expect(mockReset).toHaveBeenCalledTimes(1);
  });
});
