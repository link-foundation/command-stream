import spawn from './cross-spawn.cjs';
export default spawn;
export { spawn };
export const sync: typeof spawn.sync;
export const spawnSync: typeof spawn.spawnSync;
