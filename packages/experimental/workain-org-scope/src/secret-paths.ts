/**
 * Files that are made to hold secrets. A view shows their names and never their content (harness-control#2938).
 *
 * It decides by name, because the content cannot be known without reading it. So a secret in any other file, or in
 * the session itself, is shown; ROLES.md says so.
 *
 * @module @deepseek-ai/dsh-workain-org-scope/src/secret-paths
 */

const DIRECTORIES: ReadonlySet<string> = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.workain', '.git', '.secrets', 'secrets',
])

const FILES: ReadonlySet<string> = new Set([
  '.npmrc', '.netrc', '.pypirc', '.pgpass', '.htpasswd', '.git-credentials', '.dockercfg', '.vault-token', 'my.cnf', '.my.cnf', '.s3cfg', 'auth.json',
])

const PATTERNS: readonly RegExp[] = [
  // Environment files: `.env`, `.env.local`, `.envrc`, `production.env`.
  /^\.env/u,
  /\.env$/u,
  // Private keys, key stores and state files that carry credentials.
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/u,
  /\.(?:pem|key|p12|pfx|p8|jks|keystore|kdbx?|ppk|ovpn|tfvars|tfstate)$/u,
  // Credential stores by name, in a data format or without one. Source files such as `token.ts` are not meant.
  /^\.?(?:.*[-_.])?(?:credentials?|secrets?|tokens?)(?:\.(?:json|ya?ml|toml|ini|txt|csv|cfg|conf|properties|xml))?$/u,
  /^service[-_]?account.*\.json$/u,
  /^client_secret.*\.json$/u,
  /^kubeconfig/u,
]

/** Endings of a copy that an editor, a tool or a person keeps next to a file. */
const BACKUP = /(?:\.(?:bak|backup|old|orig|save)|~)+$/u

/**
 * @param path - a path below the folder of a session, in POSIX form; every part of it counts.
 * @returns whether the file is one that holds secrets by its name, or lies in a folder that does.
 */
export function isSecretPath(path: string): boolean {
  const parts = path.toLowerCase().split('/').filter(part => part !== '')
  // A copy of a secret is one too.
  const file = parts.at(-1)?.replace(BACKUP, '')
  return file !== undefined
    && (parts.some(part => DIRECTORIES.has(part)) || FILES.has(file) || PATTERNS.some(pattern => pattern.test(file)))
}
