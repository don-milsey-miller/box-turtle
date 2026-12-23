// Repository identities across providers (dev ADR 0045). A bare "owner/name" is GitHub, as it always was;
// "gitlab:group/sub/project" is a project on this installation's one GitLab CE instance. The same path on both
// providers is two identities, so grants, queue keys ("repo#n") and hand-offs never mix them up.
'use strict';

const GITHUB_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const GITLAB = 'gitlab:';
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;
const GITLAB_MAX_SEGMENTS = 21;      // 20 levels of groups and subgroups, then the project
const GITLAB_MAX_PATH = 255;
const PROVIDERS = { github: 'GitHub', gitlab: 'GitLab' };

// {provider, path} for a valid identity, else null
function parse(id) {
  if (typeof id !== 'string') return null;
  if (!id.startsWith(GITLAB)) return GITHUB_RE.test(id) ? { provider: 'github', path: id } : null;
  const path = id.slice(GITLAB.length);
  if (!path || path.length > GITLAB_MAX_PATH) return null;
  const segs = path.split('/');
  if (segs.length < 2 || segs.length > GITLAB_MAX_SEGMENTS) return null;
  for (const s of segs) {
    if (!SEGMENT_RE.test(s) || /\.(git|atom)$/i.test(s) || s.endsWith('.') || s.includes('..')) return null;
  }
  return { provider: 'gitlab', path };
}

const valid = (id) => parse(id) !== null;
const providerOf = (id) => (parse(id) || {}).provider || null;
const isGitLab = (id) => providerOf(id) === 'gitlab';
// The folder a turtle's clone of it lives in under /work: the last part of the path, as git names it
const dir = (id) => { const p = parse(id); return p ? p.path.split('/').pop() : ''; };
// For people: "owner/name" on GitHub stays as it reads today; GitLab says so
const label = (id) => (isGitLab(id) ? `GitLab ${id.slice(GITLAB.length)}` : id);
// An issue is #n on both; a pull request is #n on GitHub, a merge request !n on GitLab
const changeRef = (id, n) => (isGitLab(id) ? `!${n}` : `#${n}`);
const changeName = (id) => (isGitLab(id) ? 'merge request' : 'pull request');
// Why an identity is refused, in words for the person or the file's author
function problem(id) {
  if (valid(id)) return null;
  const s = String(id);
  if (s.startsWith(GITLAB)) return `"${s}" is not a GitLab project path (gitlab:group/project, groups may be nested).`;
  return `"${s}" is not owner/name.`;
}

module.exports = { parse, valid, providerOf, isGitLab, dir, label, changeRef, changeName, problem, GITHUB_RE, PROVIDERS };
