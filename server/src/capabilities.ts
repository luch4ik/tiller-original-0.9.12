/** UI hints only. Server authorization remains authoritative. Fail closed. */
export function workspaceCapabilities(env = process.env) {
  const owner = env.TILLER_ISOLATED_CHAT !== '1';
  return {
    owner, coding: owner, shell: true, generation: true, speechOutput: true,
    calls: true, notifications: true, defaultModel: true, rename: true,
    devices: owner || env.TILLER_ISOLATED_DEVICES === '1',
    gates: owner || env.TILLER_ISOLATED_GATES === '1',
    uploads: true, dictation: true, music: true,
  };
}
