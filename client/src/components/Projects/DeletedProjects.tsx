import { useId } from 'react';
import { Button } from '@librechat/client';
import {
  useDeletedWorkspaceProjectsQuery,
  useRestoreProjectWorkspaceMutation,
} from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function DeletedProjects({ locale }: { locale?: string }) {
  const localize = useLocalize();
  const id = useId();
  const query = useDeletedWorkspaceProjectsQuery();
  const restore = useRestoreProjectWorkspaceMutation();
  const projects = query.data?.pages.flatMap((page) => page.projects) ?? [];

  if (projects.length === 0 && !query.isError && !restore.isError) {
    return null;
  }

  return (
    <section
      aria-labelledby={id}
      className="border-border-light mt-3 space-y-3 rounded-xl border p-3"
    >
      <h2 id={id} className="text-sm font-semibold">
        {localize('com_ui_project_recently_deleted')}
      </h2>
      <ul className="space-y-2">
        {projects.map(({ id: projectId, name, restoreUntil }) => (
          <li key={projectId} className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="break-all text-sm font-medium">{name}</p>
              <time className="text-text-secondary text-xs" dateTime={restoreUntil}>
                {localize('com_ui_project_restore_until', {
                  date: new Intl.DateTimeFormat(locale, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }).format(new Date(restoreUntil)),
                })}
              </time>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={restore.isLoading}
              onClick={() => restore.mutate(projectId)}
            >
              {localize('com_ui_project_restore')}
            </Button>
          </li>
        ))}
      </ul>
      {restore.isError && <p role="alert">{localize('com_ui_project_restore_error')}</p>}
      {query.isError && (
        <div className="space-y-2">
          <p role="alert">{localize('com_ui_project_deleted_load_error')}</p>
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
      )}
      {!query.isError && query.hasNextPage && (
        <Button
          type="button"
          size="sm"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
    </section>
  );
}
