// Code-host writes that bypass review of the default branch are refused before approval is requested
// (harness-control#2263, merge-policy design P0, agent-lab-manager Tasks/20261207_dsh_forge_merge_policy/design.md §5).
// A one-time approval is not a merge policy: any Host-side answerer can grant it, so these paths are closed outright.

// Case-insensitive: GitHub routes `PROTECTION`, `Protection` and `%50rotection` (already decoded) to the protection endpoint.
const PROTECTION = /^repos\/[^/]+\/[^/]+\/branches\/.+\/protection(\/|$)/i;
const CONTENTS = /^repos\/([^/]+)\/([^/]+)\/contents(\/|$)/;

/**
 * Branch name as the contents API may resolve it: surrounding whitespace trimmed, a `refs/heads/` or `heads/` prefix
 * removed, compared case-insensitively, so `Main`, ` main` and `heads/main` cannot pass for `main`.
 */
const branchName = value => value.trim().replace(/^(refs\/)?heads\//i, '').toLowerCase();

/**
 * @param {object} request
 * @param {'github'|'gitlab'} request.provider
 * @param {string} request.pathname decoded API-relative path, without the query
 * @param {string} request.method
 * @param {unknown} request.body parsed JSON body, or undefined
 * @param {(path: string) => Promise<unknown>} request.read GET with the same connection, used to learn the default branch
 * @returns {Promise<string|undefined>} the refusal message, or undefined when the write may proceed to approval
 */
export async function refuseProtectedWrite({provider, pathname, method, body, read}) {
  if (method === 'GET' || provider !== 'github') return undefined;
  if (PROTECTION.test(pathname)) {
    return 'Changing branch protection is not available to agents: it would remove the review requirement on that branch.';
  }
  const contents = CONTENTS.exec(pathname);
  if (contents && (method === 'PUT' || method === 'DELETE')) {
    const branch = body !== null && typeof body === 'object' ? body.branch : undefined;
    const noBranch = 'Writing repository contents without a "branch" commits to the default branch and is not available to agents. Commit to a feature branch and open a pull request.';
    if (typeof branch !== 'string' || branchName(branch) === '') return noBranch;
    let repository;
    try { repository = await read(`repos/${encodeURIComponent(contents[1])}/${encodeURIComponent(contents[2])}`); }
    catch { return 'The default branch of this repository could not be read, so a contents write is refused. Try again later.'; }
    const defaultBranch = repository !== null && typeof repository === 'object' ? repository.default_branch : undefined;
    if (typeof defaultBranch !== 'string' || defaultBranch === '') {
      return 'The default branch of this repository could not be read, so a contents write is refused. Try again later.';
    }
    if (branchName(branch) === branchName(defaultBranch)) {
      return `Writing repository contents to the default branch (${defaultBranch}) is not available to agents. Commit to a feature branch and open a pull request.`;
    }
  }
  return undefined;
}
