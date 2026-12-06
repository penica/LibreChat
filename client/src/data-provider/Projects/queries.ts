import { useContext } from 'react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  ProjectAvailableFilesParams,
  ProjectAvailableFilesResponse,
  ProjectListParams,
  ProjectListResponse,
  TChatProject,
  TChatProjectFile,
  TProjectWorkspaceResponse,
  TWorkspaceFolderPage,
  TRecoverableWorkspaceProjects,
  TSharedWorkspaceProjects,
} from 'librechat-data-provider';
import type {
  UseInfiniteQueryOptions,
  QueryObserverResult,
  UseQueryOptions,
} from '@tanstack/react-query';
import { ProjectNamesContext } from '~/Providers/ProjectNamesContext';
import useProjectsAccess from '~/hooks/Roles/useProjectsAccess';

export const useProjectsInfiniteQuery = (
  params: ProjectListParams = {},
  config?: UseInfiniteQueryOptions<ProjectListResponse, unknown>,
) => {
  const { sortBy, sortDirection, search, limit } = params;
  const { canUse } = useProjectsAccess();

  return useInfiniteQuery<ProjectListResponse>({
    queryKey: [QueryKeys.projects, { sortBy, sortDirection, search, limit }],
    queryFn: ({ pageParam }) =>
      dataService.listProjects({
        sortBy,
        sortDirection,
        search,
        limit,
        cursor: pageParam?.toString(),
      }),
    getNextPageParam: (lastPage) => lastPage?.nextCursor ?? undefined,
    keepPreviousData: true,
    staleTime: 5 * 60 * 1000,
    cacheTime: 30 * 60 * 1000,
    ...config,
    enabled: canUse && (config?.enabled ?? true),
  });
};

export const useProjectQuery = (
  projectId?: string | null,
  config?: UseQueryOptions<TChatProject>,
): QueryObserverResult<TChatProject, unknown> => {
  const { canUse } = useProjectsAccess();
  return useQuery<TChatProject>(
    [QueryKeys.project, projectId],
    () => dataService.getProjectById(projectId ?? ''),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
      enabled: canUse && Boolean(projectId) && (config?.enabled ?? true),
    },
  );
};
/**
 * A project's name for a row that only carries its id. The sidebar already holds the
 * recent projects, so a name found there costs no request; only a project past that
 * list is fetched, once per id. A record written by id (a rename) still wins.
 */
export const useProjectName = (projectId?: string | null): string | undefined => {
  const listed = useContext(ProjectNamesContext);
  const listedName = projectId ? listed?.names.get(projectId) : undefined;
  const { data: project } = useProjectQuery(projectId, {
    enabled: Boolean(projectId) && !listed?.isPending && listedName == null,
  });
  return project?.name ?? listedName;
};
export const useProjectFilesQuery = (
  projectId?: string | null,
  config?: UseQueryOptions<TChatProjectFile[]>,
): QueryObserverResult<TChatProjectFile[], unknown> => {
  const { canUse } = useProjectsAccess();
  return useQuery<TChatProjectFile[]>(
    [QueryKeys.projectFiles, projectId],
    () => dataService.getProjectFiles(projectId ?? ''),
    {
      refetchOnWindowFocus: false,
      ...config,
      enabled: canUse && Boolean(projectId) && (config?.enabled ?? true),
    },
  );
};
export const useProjectAvailableFilesInfiniteQuery = (
  projectId?: string | null,
  params: ProjectAvailableFilesParams = {},
  config?: UseInfiniteQueryOptions<ProjectAvailableFilesResponse, unknown>,
) => {
  const queryParams = { limit: params.limit, search: params.search };
  const { canUse } = useProjectsAccess();

  return useInfiniteQuery<ProjectAvailableFilesResponse>({
    queryKey: [QueryKeys.projectAvailableFiles, projectId, queryParams],
    queryFn: ({ pageParam }) =>
      dataService.getAvailableProjectFiles(projectId ?? '', {
        ...queryParams,
        cursor: pageParam?.toString(),
      }),
    getNextPageParam: (lastPage) => lastPage?.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
    ...config,
    enabled: canUse && Boolean(projectId) && (config?.enabled ?? true),
  });
};

export function useProjectWorkspaceQuery(projectId: string) {
  const { canUse } = useProjectsAccess();
  return useQuery<TProjectWorkspaceResponse>({
    queryKey: [QueryKeys.projectWorkspace, projectId],
    queryFn: () => dataService.getProjectWorkspace(projectId),
    enabled: canUse && Boolean(projectId),
    retry: false,
  });
}

export function useWorkspaceFoldersQuery(path: string, open: boolean) {
  return useInfiniteQuery<TWorkspaceFolderPage>({
    queryKey: [QueryKeys.workspaceFolders, path],
    queryFn: ({ pageParam }) => dataService.listWorkspaceFolders(path, pageParam?.toString()),
    getNextPageParam: (last) => last.nextCursor,
    enabled: open,
  });
}

export function useDeletedWorkspaceProjectsQuery() {
  const { canUse } = useProjectsAccess();
  return useInfiniteQuery<TRecoverableWorkspaceProjects>({
    queryKey: [QueryKeys.deletedWorkspaceProjects],
    queryFn: ({ pageParam }) => dataService.listDeletedWorkspaceProjects(pageParam?.toString()),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: canUse,
    retry: false,
  });
}

export function useWorkspaceDeletionReviewsQuery(projectId: string, open: boolean) {
  const { canUse } = useProjectsAccess();
  return useQuery({
    queryKey: [QueryKeys.workspaceDeletionReviews, projectId],
    queryFn: () => dataService.listWorkspaceDeletionReviews(projectId),
    enabled: canUse && Boolean(projectId) && open,
    retry: false,
    refetchInterval: open ? 5000 : false,
  });
}

export function useSharedWorkspaceProjectsQuery() {
  const { canUse } = useProjectsAccess();
  return useInfiniteQuery<TSharedWorkspaceProjects>({
    queryKey: [QueryKeys.sharedWorkspaceProjects],
    queryFn: ({ pageParam }) => dataService.listSharedWorkspaceProjects(pageParam?.toString()),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: canUse,
    retry: false,
  });
}

export function useWorkspaceMembersQuery(projectId: string, open: boolean) {
  const { canUse } = useProjectsAccess();
  return useQuery({
    queryKey: [QueryKeys.workspaceMembers, projectId],
    queryFn: () => dataService.listWorkspaceMembers(projectId),
    enabled: canUse && Boolean(projectId) && open,
    retry: false,
  });
}
