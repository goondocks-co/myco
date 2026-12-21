import fs from 'node:fs';
import path from 'node:path';

const file = (home: string) => path.join(home, 'member', 'protocol-update');
export const protocolUpdatePending = (home: string) => fs.existsSync(file(home));

/** A hook can request the helper's next check without loading the installer. */
export function requestProtocolUpdate(home: string) {
  try {
    fs.mkdirSync(path.dirname(file(home)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file(home), '', { mode: 0o600 });
  } catch (error) { console.error('Could not request a protocol update:', String(error)); }
}

export function takeProtocolUpdate(home: string) {
  try { fs.unlinkSync(file(home)); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
