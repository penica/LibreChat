import { useId, useState } from 'react';
import { Button, Input, Label, Spinner } from '@librechat/client';
import type { FormEvent } from 'react';
import { useAttachProjectWorkspaceMutation, useProjectWorkspaceQuery } from '~/data-provider';
import WorkspaceMembers from './WorkspaceMembers';
import DeletionReviews from './DeletionReviews';
import FolderBrowser from './FolderBrowser';
import { useLocalize } from '~/hooks';

export default function ProjectFolder({
  projectId,
  collaborator = false,
  browse = false,
}: {
  projectId: string;
  collaborator?: boolean;
  browse?: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const hint = useId();
  const [path, setPath] = useState('');
  const query = useProjectWorkspaceQuery(projectId);
  const attach = useAttachProjectWorkspaceMutation(projectId);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (path.trim() && !attach.isLoading) {
      attach.mutate(browse ? { path: path.trim(), intent: 'link' } : path.trim());
    }
  }

  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="text-sm font-semibold">
        {localize('com_ui_project_workspace')}
      </h2>
      {query.isLoading && (
        <div role="status" aria-label={localize('com_ui_project_workspace_loading')}>
          <Spinner className="size-4" />
        </div>
      )}
      {query.isError && (
        <div className="space-y-2">
          <p role="alert">{localize('com_ui_project_workspace_load_error')}</p>
          <Button type="button" size="sm" onClick={() => void query.refetch()}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      )}
      {!query.isError && query.data?.workspace && (
        <div className="space-y-2">
          <p className="text-sm break-all">
            {localize('com_ui_project_workspace_attached')} <code>{query.data.workspace.path}</code>
          </p>
          <div className="flex flex-wrap gap-2">
            <DeletionReviews projectId={projectId} />
            {!collaborator && <WorkspaceMembers projectId={projectId} />}
          </div>
        </div>
      )}
      {query.isSuccess && !query.data?.workspace && !collaborator && (
        <form className="space-y-2" onSubmit={submit}>
          <Label htmlFor={`${id}-path`}>{localize('com_ui_project_workspace_path')}</Label>
          <p id={hint} className="text-text-secondary text-xs">
            {localize(
              browse ? 'com_ui_workspace_folder_actions_hint' : 'com_ui_project_workspace_hint',
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${id}-path`}
              aria-describedby={hint}
              variant="outlined"
              className="min-w-32 flex-1"
              placeholder="docs/notes"
              value={path}
              autoComplete="off"
              onChange={(event) => {
                if (attach.isError) attach.reset();
                setPath(event.target.value);
              }}
              disabled={attach.isLoading}
              required
            />
            <Button type="submit" size="sm" disabled={!path.trim() || attach.isLoading}>
              {attach.isLoading && <Spinner className="size-4" aria-hidden="true" />}
              {localize(
                browse ? 'com_ui_workspace_link_folder' : 'com_ui_project_workspace_attach',
              )}
            </Button>
            {browse && (
              <>
                <Button
                  type="button"
                  size="sm"
                  disabled={!path.trim() || attach.isLoading}
                  onClick={() => attach.mutate({ path: path.trim(), intent: 'create' })}
                >
                  {localize('com_ui_workspace_create_folder')}
                </Button>
                <FolderBrowser projectId={projectId} disabled={attach.isLoading} />
              </>
            )}
          </div>
          {attach.isError && (
            <p role="alert">
              {localize(
                browse ? 'com_ui_workspace_link_error' : 'com_ui_project_workspace_attach_error',
              )}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
