import { useId } from 'react';
import { Button } from '@librechat/client';
import { useSharedWorkspaceProjectsQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function SharedProjects({ onOpen }: { onOpen: (projectId: string) => void }) {
  const localize = useLocalize();
  const id = useId();
  const query = useSharedWorkspaceProjectsQuery();
  const projects = query.data?.pages.flatMap((page) => page.projects) ?? [];

  if (projects.length === 0 && !query.isError) return null;
  return (
    <section
      aria-labelledby={id}
      className="border-border-light mt-3 space-y-3 rounded-xl border p-3"
    >
      <h2 id={id} className="text-sm font-semibold">
        {localize('com_ui_workspace_shared_projects')}
      </h2>
      <ul className="flex flex-wrap gap-2">
        {projects.map(({ id: projectId, name }) => (
          <li key={projectId}>
            <Button type="button" size="sm" onClick={() => onOpen(projectId)}>
              {name}
            </Button>
          </li>
        ))}
      </ul>
      {query.isError ? (
        <div className="space-y-2">
          <p role="alert">{localize('com_ui_workspace_shared_projects_error')}</p>
          <Button
            type="button"
            size="sm"
            onClick={() =>
              query.isFetchNextPageError ? void query.fetchNextPage() : void query.refetch()
            }
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      ) : query.hasNextPage ? (
        <Button
          type="button"
          size="sm"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {localize('com_ui_load_more')}
        </Button>
      ) : null}
    </section>
  );
}
