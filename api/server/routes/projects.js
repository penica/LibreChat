const express = require('express');
const { Permissions } = require('librechat-data-provider');
const {
  createProjectHandlers,
  createWorkspaceHandlers,
  isRagEnabled,
  requireProjectsPermission,
} = require('@librechat/api');
const { configMiddleware, requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();
const handlers = createProjectHandlers({
  isRagEnabled: () => isRagEnabled(process.env.RAG_API_URL),
  listChatProjects: db.listChatProjects,
  createChatProject: db.createChatProject,
  getChatProject: db.getChatProject,
  getCollaborativeChatProject: db.getCollaborativeChatProject,
  updateChatProject: db.updateChatProject,
  deleteChatProject: db.deleteChatProject,
  assignConversationToProject: db.assignConversationToProject,
  addChatProjectFile: db.addChatProjectFile,
  removeChatProjectFile: db.removeChatProjectFile,
  getProjectFiles: db.getProjectFiles,
  getAvailableProjectFiles: db.getAvailableProjectFiles,
});
const workspace = createWorkspaceHandlers(
  { ...db, getConvo: (user, id) => db.getConvo(user, id, { omitMessages: true }) },
  handlers.deleteProject,
);
const checkProjectsUse = requireProjectsPermission(Permissions.USE, db);
const checkProjectsCreate = requireProjectsPermission(Permissions.CREATE, db);

router.use(requireJwtAuth);
router.use(checkProjectsUse);
router.get('/', handlers.listProjects);
router.post('/', checkProjectsCreate, configMiddleware, handlers.createProject);
router.put('/conversations/:conversationId', handlers.assignConversationToProject);
router.get('/:projectId/files/available', handlers.listAvailableProjectFiles);
router.get('/:projectId/files', handlers.listProjectFiles);
router.post('/:projectId/files', configMiddleware, handlers.addProjectFile);
router.delete('/:projectId/files/:fileId', handlers.removeProjectFile);
router.get('/workspaces/folders', configMiddleware, workspace.browse);
router.get('/workspaces/shared', configMiddleware, workspace.listShared);
router.get('/workspaces/deleted', configMiddleware, workspace.listDeleted);
router.get('/:projectId/workspace/members', configMiddleware, workspace.listMembers);
router.post('/:projectId/workspace/members', configMiddleware, workspace.addMember);
router.delete('/:projectId/workspace/members/:memberId', configMiddleware, workspace.removeMember);
router.get('/:projectId/workspace/reviews', configMiddleware, workspace.listReviews);
router.post('/:projectId/workspace/reviews/:requestId', configMiddleware, workspace.decideReview);
router.get('/:projectId/workspace', configMiddleware, workspace.get);
router.post('/:projectId/workspace', configMiddleware, workspace.attach);
router.post('/:projectId/workspace/restore', configMiddleware, workspace.restore);
router.get('/:projectId', configMiddleware, handlers.getProject);
router.patch('/:projectId', configMiddleware, handlers.updateProject);
router.delete('/:projectId', configMiddleware, workspace.remove);

module.exports = router;
