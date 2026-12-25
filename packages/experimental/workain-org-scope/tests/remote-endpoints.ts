/** Endpoint names of the `@Remote` methods in one file: a string or `name:` rename, else the member. */
export function remoteEndpoints(source: string): string[] {
  const lines = source.split('\n')
  const endpoints: string[] = []
  for (let index = 0; index < lines.length; index++) {
    const decorator = /^\s*@Remote\b(.*)$/.exec(lines[index]!)
    if (decorator === null) continue
    let argument = decorator[1]!
    let depth = (argument.match(/\(/g) ?? []).length - (argument.match(/\)/g) ?? []).length
    while (depth > 0) {
      index++
      argument += lines[index]!
      depth += (lines[index]!.match(/\(/g) ?? []).length - (lines[index]!.match(/\)/g) ?? []).length
    }
    index++
    while (/^\s*@/.test(lines[index]!)) index++
    const renamed = /^\s*\(\s*'([^']+)'/.exec(argument) ?? /\bname:\s*'([^']+)'/.exec(argument)
    const member = /^\s*(?:public\s+)?(?:async\b\s*)?\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/.exec(lines[index]!)
    if (renamed === null && member === null) throw new Error(`cannot read the member after @Remote: ${lines[index]}`)
    endpoints.push(renamed?.[1] ?? member![1]!)
  }
  return endpoints
}
