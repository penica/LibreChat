import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import DeletedProjects from './DeletedProjects';

const mockQuery = jest.fn();
const mockRestore = jest.fn();
const mockMutate = jest.fn();
const mockNext = jest.fn();

jest.mock('~/data-provider', () => ({
  useDeletedWorkspaceProjectsQuery: () => mockQuery(),
  useRestoreProjectWorkspaceMutation: () => mockRestore(),
}));

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return { Button: (props: ComponentProps<'button'>) => createElement('button', props) };
});

const page = {
  projects: [{ id: 'project', name: 'Research', restoreUntil: '2026-01-31T12:00:00.000Z' }],
};

describe('DeletedProjects', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRestore.mockReturnValue({ mutate: mockMutate });
  });

  it('shows the deadline and restores the selected project', () => {
    mockQuery.mockReturnValue({ data: { pages: [page] } });
    render(<DeletedProjects locale="en" />);
    expect(screen.getByText('Research')).toBeTruthy();
    expect(screen.getByText('com_ui_project_restore_until').getAttribute('datetime')).toBe(
      page.projects[0].restoreUntil,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_project_restore' }));
    expect(mockMutate).toHaveBeenCalledWith('project');
  });

  it('loads one more page', () => {
    mockQuery.mockReturnValue({
      data: { pages: [page] },
      hasNextPage: true,
      fetchNextPage: mockNext,
    });
    render(<DeletedProjects locale="en" />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_load_more' }));
    expect(mockNext).toHaveBeenCalledTimes(1);
  });

  it('does not render a section for an empty list', () => {
    mockQuery.mockReturnValue({ data: { pages: [{ projects: [] }] } });
    const { container } = render(<DeletedProjects locale="en" />);
    expect(container.firstChild).toBeNull();
  });
});
