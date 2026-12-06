import { useRef, useState } from 'react';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogTitle,
} from '@librechat/client';
import type { TWorkspaceDeletionReview } from 'librechat-data-provider';
import {
  useDecideWorkspaceDeletionMutation,
  useWorkspaceDeletionReviewsQuery,
} from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function DeletionReviews({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<TWorkspaceDeletionReview | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const query = useWorkspaceDeletionReviewsQuery(projectId, open);
  const decide = useDecideWorkspaceDeletionMutation(projectId);

  function changeOpen(next: boolean) {
    if (decide.isLoading) return;
    if (!next) {
      setSelected(null);
      decide.reset();
    }
    setOpen(next);
  }

  function submit(requestId: string, approved: boolean) {
    if (decide.isLoading) return;
    decide.mutate({ requestId, approved }, { onSettled: () => setSelected(null) });
  }

  return (
    <>
      <Button ref={trigger} type="button" size="sm" onClick={() => changeOpen(true)}>
        {localize('com_ui_workspace_pending_deletions')}
      </Button>
      <OGDialog open={open} onOpenChange={changeOpen} triggerRef={trigger}>
        <OGDialogContent className="max-h-[80vh] overflow-auto">
          <OGDialogTitle>{localize('com_ui_workspace_pending_deletions')}</OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_workspace_deletions_help')}</OGDialogDescription>
          {query.isLoading && <p role="status">{localize('com_ui_project_workspace_loading')}</p>}
          {query.isError && (
            <div className="space-y-2">
              <p role="alert">{localize('com_ui_workspace_deletions_load_error')}</p>
              <Button type="button" size="sm" onClick={() => void query.refetch()}>
                {localize('com_ui_retry')}
              </Button>
            </div>
          )}
          {decide.isError && <p role="alert">{localize('com_ui_workspace_deletions_error')}</p>}
          {decide.data && (
            <p role="status">
              {localize(
                decide.data.outcome === 'removed'
                  ? 'com_ui_workspace_deletion_removed'
                  : 'com_ui_workspace_deletion_denied',
              )}
            </p>
          )}
          {query.isSuccess && query.data.reviews.length === 0 && (
            <p>{localize('com_ui_workspace_deletions_empty')}</p>
          )}
          <ul className="space-y-3">
            {query.data?.reviews.map((item) => (
              <li
                key={item.requestId}
                className="border-border-light space-y-2 rounded-lg border p-3"
              >
                <p className="break-all">
                  <code>{item.path}</code>
                </p>
                <p className="text-text-secondary text-xs">
                  {localize('com_ui_workspace_deletion_entries', { count: item.entries })}
                </p>
                {selected?.requestId === item.requestId ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={decide.isLoading}
                      onClick={() => submit(item.requestId, true)}
                    >
                      {localize('com_ui_workspace_deletion_confirm')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={decide.isLoading}
                      onClick={() => setSelected(null)}
                    >
                      {localize('com_ui_cancel')}
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={decide.isLoading}
                      onClick={() => {
                        decide.reset();
                        setSelected(item);
                      }}
                    >
                      {localize('com_ui_workspace_deletion_review')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={decide.isLoading}
                      onClick={() => submit(item.requestId, false)}
                    >
                      {localize('com_ui_workspace_deletion_deny')}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
