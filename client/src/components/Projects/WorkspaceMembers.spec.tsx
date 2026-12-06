import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import SharedProjects from './SharedProjects';
import WorkspaceMembers from './WorkspaceMembers';

const mockInvite = jest.fn();
const mockRevoke = jest.fn();
const mockMemberQuery = jest.fn();
const mockSharedQuery = jest.fn();
const mockLoadMore = jest.fn();

jest.mock('~/data-provider', () => ({
  useInviteWorkspaceMemberMutation: () => ({ mutate: mockInvite }),
  useRevokeWorkspaceMemberMutation: () => ({ mutate: mockRevoke }),
  useWorkspaceMembersQuery: (...args: unknown[]) => mockMemberQuery(...args),
  useSharedWorkspaceProjectsQuery: () => mockSharedQuery(),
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
    OGDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    OGDialogContent: ({ children }: { children: ReactNode }) =>
      createElement('div', null, children),
    OGDialogDescription: ({ children }: { children: ReactNode }) =>
      createElement('p', null, children),
    OGDialogTitle: ({ children }: { children: ReactNode }) => createElement('h2', null, children),
  };
});

describe('workspace sharing controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMemberQuery.mockReturnValue({
      isSuccess: true,
      data: { members: [{ id: 'm1', email: 'member@example.test' }] },
    });
    mockSharedQuery.mockReturnValue({
      data: { pages: [{ projects: [{ id: 'p1', name: 'Research' }] }] },
      hasNextPage: true,
      fetchNextPage: mockLoadMore,
    });
  });

  it('lets an owner grant or revoke access from the collaborator dialog', () => {
    render(<WorkspaceMembers projectId="p1" />);
    expect(mockMemberQuery).toHaveBeenLastCalledWith('p1', false);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_collaborators' }));
    expect(mockMemberQuery).toHaveBeenLastCalledWith('p1', true);
    expect(screen.getByText('member@example.test')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('com_ui_workspace_collaborator_email'), {
      target: { value: 'another@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_collaborator_add' }));
    expect(mockInvite).toHaveBeenCalledWith('another@example.test', expect.any(Object));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_workspace_collaborator_revoke' }));
    expect(mockRevoke).toHaveBeenCalledWith('m1');
  });

  it('lets a collaborator open a shared project and fetch another page', () => {
    const open = jest.fn();
    render(<SharedProjects onOpen={open} />);
    fireEvent.click(screen.getByRole('button', { name: 'Research' }));
    expect(open).toHaveBeenCalledWith('p1');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_load_more' }));
    expect(mockLoadMore).toHaveBeenCalledTimes(1);
  });
});
