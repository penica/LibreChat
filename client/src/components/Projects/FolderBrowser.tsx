import { useMemo, useRef } from 'react';
import { atom, createStore, useAtom } from 'jotai';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogTitle,
} from '@librechat/client';
import { useAttachProjectWorkspaceMutation, useWorkspaceFoldersQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

type Selection = { path: string; selection: string };
const browser = atom<{ path: string; selection?: Selection } | null>(null);

export default function FolderBrowser({
  projectId,
  disabled,
}: {
  projectId: string;
  disabled: boolean;
}) {
  const localize = useLocalize();
  const store = useMemo(createStore, []);
  const [state, setState] = useAtom(browser, { store });
  const trigger = useRef<HTMLButtonElement>(null);
  const path = state?.path ?? '';
  const attach = useAttachProjectWorkspaceMutation(projectId);
  const query = useWorkspaceFoldersQuery(path, state !== null);
  const parts = path ? path.split('/') : [];
  const folders = query.data?.pages.flatMap((page) => page.folders) ?? [];

  function navigate(path: string) {
    attach.reset();
    setState({ path });
  }

  return (
    <>
      <Button
        ref={trigger}
        type="button"
        size="sm"
        disabled={disabled}
        onClick={() => navigate('')}
      >
        {localize('com_ui_workspace_browse_folders')}
      </Button>
      <OGDialog
        open={state !== null}
        onOpenChange={(open) => {
          if (!open && !attach.isLoading) setState(null);
        }}
        triggerRef={trigger}
      >
        <OGDialogContent className="max-h-[80vh] overflow-auto">
          <OGDialogTitle>{localize('com_ui_workspace_browse_folders')}</OGDialogTitle>
          <OGDialogDescription>{localize('com_ui_workspace_browse_hint')}</OGDialogDescription>
          <nav
            aria-label={localize('com_ui_workspace_browse_folders')}
            className="flex flex-wrap gap-2"
          >
            {['', ...parts].map((part, index) => (
              <Button
                key={index}
                type="button"
                size="sm"
                disabled={attach.isLoading}
                aria-current={index === parts.length ? 'location' : undefined}
                onClick={() => navigate(parts.slice(0, index).join('/'))}
              >
                {part || localize('com_ui_workspace_browse_root')}
              </Button>
            ))}
          </nav>
          {query.isLoading && <p role="status">{localize('com_ui_project_workspace_loading')}</p>}
          {query.isError && (
            <div className="space-y-2">
              <p role="alert">{localize('com_ui_workspace_browse_error')}</p>
              <Button type="button" size="sm" onClick={() => void query.refetch()}>
                {localize('com_ui_retry')}
              </Button>
            </div>
          )}
          {query.isSuccess && folders.length === 0 && (
            <p>{localize('com_ui_workspace_browse_empty')}</p>
          )}
          <ul className="space-y-2">
            {folders.map(({ name, selection, selectable }) => {
              const relative = path ? `${path}/${name}` : name;
              return (
                <li key={name} className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={attach.isLoading}
                    aria-label={localize('com_ui_workspace_browse_open', { name })}
                    onClick={() => navigate(relative)}
                    className="max-w-full break-all"
                  >
                    {name}
                  </Button>
                  {selectable && selection ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={attach.isLoading}
                      aria-label={localize('com_ui_workspace_browse_select', { name })}
                      aria-pressed={state?.selection?.path === relative}
                      onClick={() => {
                        attach.reset();
                        setState({ path, selection: { path: relative, selection } });
                      }}
                    >
                      {localize('com_ui_select')}
                    </Button>
                  ) : (
                    <span>{localize('com_ui_workspace_browse_unavailable')}</span>
                  )}
                </li>
              );
            })}
          </ul>
          {query.hasNextPage && (
            <Button
              type="button"
              size="sm"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
          {state?.selection && (
            <p role="status" className="break-all">
              {localize('com_ui_workspace_browse_selected', { name: state.selection.path })}
            </p>
          )}
          {attach.isError && <p role="alert">{localize('com_ui_workspace_link_error')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              disabled={attach.isLoading}
              onClick={() => setState(null)}
            >
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={attach.isLoading || !state?.selection}
              onClick={() => {
                if (!state?.selection) return;
                attach.mutate(
                  { ...state.selection, intent: 'link' },
                  {
                    onSuccess: () => setState(null),
                    onError: () => setState({ path }),
                  },
                );
              }}
            >
              {localize('com_ui_workspace_link_folder')}
            </Button>
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
