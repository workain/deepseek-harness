/** Branch-name templates and checkout directory names for session trees. */

/** Values a template may reference; an absent value renders `{x?…}` sections empty. */
export interface NameVariables {
  slug: string
  session: string
  workspace?: string
  issue?: string
  user?: string
  date?: string
}

const VARIABLES = new Set(['slug', 'session', 'workspace', 'issue', 'user', 'date'])
const MAX_BRANCH = 100

function closing(template: string, open: number): number {
  let depth = 0
  for (let index = open; index < template.length; index++) {
    if (template[index] === '{') depth++
    else if (template[index] === '}' && --depth === 0) return index
  }
  throw new Error(`workain-forge: branch template has an unclosed "{": ${JSON.stringify(template)}`)
}

/**
 * Render a template: `{name}` inserts a variable; `{name?body}` renders `body` only when `name` is set.
 * @param template - the configured template.
 * @param vars - variable values.
 * @returns the raw rendered text, before branch-name normalisation.
 * @throws for an unknown variable or unbalanced braces.
 */
export function renderTemplate(template: string, vars: NameVariables): string {
  let output = ''
  for (let index = 0; index < template.length; index++) {
    const char = template[index]
    if (char === '}') throw new Error(`workain-forge: branch template has an unmatched "}": ${JSON.stringify(template)}`)
    if (char !== '{') { output += char; continue }
    const end = closing(template, index)
    const inner = template.slice(index + 1, end)
    const question = inner.indexOf('?')
    const name = question === -1 ? inner : inner.slice(0, question)
    if (!VARIABLES.has(name)) throw new Error(`workain-forge: branch template uses an unknown variable {${name}}.`)
    const value = vars[name as keyof NameVariables]
    if (question === -1) output += value ?? ''
    else if (value !== undefined && value !== '') output += renderTemplate(inner.slice(question + 1), vars)
    index = end
  }
  return output
}

/**
 * Normalise rendered text into a Git branch name: lower case, `[a-z0-9._/-]`, no empty, dot-led or
 * `.lock` components, no `..`, at most 100 characters. `git check-ref-format` still validates the result.
 * @param text - rendered template text.
 * @returns the branch name, or an empty string when nothing usable remains.
 */
export function normaliseBranch(text: string): string {
  const parts = text.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').split('/')
    .map(part => part.replace(/\.{2,}/g, '.').replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/\.lock$/, '-lock'))
    .filter(part => part.length > 0)
  let branch = parts.join('/')
  if (branch.length > MAX_BRANCH) branch = branch.slice(0, MAX_BRANCH).replace(/[-./]+$/, '')
  return branch
}

/**
 * Branch name for a new session tree. The prefix applies when no issue is known.
 * @param template - configured template.
 * @param prefix - configured prefix, such as `dsh/`.
 * @param vars - variable values.
 * @param defaultBranch - the repository's default branch, which a session branch must never equal.
 * @returns a normalised branch name.
 * @throws when the result is empty or equals the default branch.
 */
export function branchName(template: string, prefix: string, vars: NameVariables, defaultBranch: string): string {
  const rendered = renderTemplate(template, vars)
  const branch = normaliseBranch(vars.issue === undefined || vars.issue === '' ? prefix + rendered : rendered)
  if (branch.length === 0) throw new Error(`workain-forge: branch template ${JSON.stringify(template)} produced an empty name.`)
  if (branch === defaultBranch) throw new Error(`workain-forge: branch template produced the default branch name ${JSON.stringify(branch)}.`)
  return branch
}

/**
 * Short, path-safe session label: the first 8 alphanumeric characters of the session id.
 * @param sessionId - the session id.
 * @returns a lower-case label.
 */
export function sessionLabel(sessionId: string): string {
  const label = sessionId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)
  if (label.length === 0) throw new Error('workain-forge: session id has no alphanumeric characters.')
  return label
}

/**
 * Checkout directory name; stable when the branch is renamed later.
 * @param branch - the branch name at creation.
 * @param sessionId - the owning session.
 * @returns a single path component.
 */
export function treeDirectoryName(branch: string, sessionId: string): string {
  return `${branch.replaceAll('/', '--')}-${sessionLabel(sessionId)}`
}
