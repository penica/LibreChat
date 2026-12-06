import { useId, useRef, useState } from 'react';
import {
  Button,
  Input,
  Label,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogTitle,
} from '@librechat/client';
import type { FormEvent } from 'react';
import {
  useInviteWorkspaceMemberMutation,
  useRevokeWorkspaceMemberMutation,
  useWorkspaceMembersQuery,
} from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function WorkspaceMembers({ projectId }: { projectId: string }) {
  const localize = useLocalize();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const query = useWorkspaceMembersQuery(projectId, open);
  const invite = useInviteWorkspaceMemberMutation(projectId);
  const revoke = useRevokeWorkspaceMemberMutation(projectId);
  const busy = invite.isLoading || revoke.isLoading;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && email.trim()) {
      invite.mutate(email.trim(), { onSuccess: () => setEmail('') });
    }
  }

  return (
    <>
      <Button ref={trigger} type="button" size="sm" onClick={() => setOpen(true)}>
        {localize('com_ui_workspace_collaborators')}
      </Button>
      <OGDialog open={open} onOpenChange={setOpen} triggerRef={trigger}>
        <OGDialogContent className="max-h-[80vh] overflow-auto">
          <OGDialogTitle>{localize('com_ui_workspace_collaborators')}</OGDialogTitle>
          <OGDialogDescription>
            {localize('com_ui_workspace_collaborators_hint')}
          </OGDialogDescription>
          <form onSubmit={submit} className="space-y-2">
            <Label htmlFor={id}>{localize('com_ui_workspace_collaborator_email')}</Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id={id}
                type="email"
                className="min-w-40 flex-1"
                value={email}
                onChange={(event) => {
                  if (invite.isError) invite.reset();
                  setEmail(event.target.value);
                }}
                disabled={busy}
                required
              />
              <Button type="submit" size="sm" disabled={busy || !email.trim()}>
                {localize('com_ui_workspace_collaborator_add')}
              </Button>
            </div>
            {invite.isError && (
              <p role="alert">{localize('com_ui_workspace_collaborator_add_error')}</p>
            )}
          </form>
          {query.isLoading && <p role="status">{localize('com_ui_project_workspace_loading')}</p>}
          {query.isError && (
            <div className="space-y-2">
              <p role="alert">{localize('com_ui_workspace_collaborators_load_error')}</p>
              <Button type="button" size="sm" onClick={() => void query.refetch()}>
                {localize('com_ui_retry')}
              </Button>
            </div>
          )}
          {query.isSuccess && query.data.members.length === 0 && (
            <p>{localize('com_ui_workspace_collaborators_empty')}</p>
          )}
          {revoke.isError && (
            <p role="alert">{localize('com_ui_workspace_collaborator_revoke_error')}</p>
          )}
          <ul className="space-y-2">
            {query.data?.members.map((member) => (
              <li key={member.id} className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 break-all">{member.email || member.name || member.id}</p>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => revoke.mutate(member.id)}
                >
                  {localize('com_ui_workspace_collaborator_revoke')}
                </Button>
              </li>
            ))}
          </ul>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
