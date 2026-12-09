/**
 * @workain/dsh-brand, node half (harness-control#2368). The empty apply gives the Loader a host-side
 * row; everything the plugin does happens in the browser half (`exports["./client"]`) and in its
 * bundle patch (cordis.patch.yml).
 */
export function apply() {}
