/** A workspace is a data/authority boundary, not a product edition.
 * Runtime isolation remains enforced independently of this display metadata. */
export function workspaceIdentity(env = process.env) {
  const sandboxed = env.TILLER_ISOLATED_CHAT === '1';
  const id = env.TILLER_WORKSPACE_ID || (sandboxed ? 'personal' : 'owner');
  return { id: /^[a-z][a-z0-9_-]{0,63}$/.test(id) ? id : 'personal',
    name: (env.TILLER_WORKSPACE_NAME || 'Personal workspace').slice(0, 80),
    role: sandboxed ? 'member' : 'administrator',
    dataScope: 'workspace', product: 'Tiller' };
}
