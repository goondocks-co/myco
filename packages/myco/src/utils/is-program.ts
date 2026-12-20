import fs from 'node:fs';

/** Whether `file` is a program this user can start. */
export function isProgram(file: string, windows = process.platform === 'win32'): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}
