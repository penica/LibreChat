import { workspaceSegments } from './paths';

describe('workspaceSegments', () => {
  it('accepts a relative path without changing valid file names', () => {
    expect(workspaceSegments('project notes/überblick.md')).toEqual([
      'project notes',
      'überblick.md',
    ]);
  });

  it.each(['', '/', '/etc', '..', './x', 'a/../b', 'a//b', 'a/', 'C:/x', 'a\\b', 'a\0b'])(
    'rejects %p',
    (path) => {
      expect(workspaceSegments(path)).toBeNull();
    },
  );
});
