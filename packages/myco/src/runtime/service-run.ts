import fs from 'node:fs';
import path from 'node:path';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { dlopen, ptr } from 'bun:ffi';
import { logFiles, serviceArguments, servicePath } from './service-arguments.js';

const FILE_APPEND_DATA = 4;
const SHARE_READ_WRITE_DELETE = 7;
const OPEN_ALWAYS = 4;
const STD_OUTPUT_HANDLE = -11;
const STD_ERROR_HANDLE = -12;

/** Windows crash reports use the process handles. JS streams can already have cached their original destinations. */
function redirect(file: string, stream: 'stdout' | 'stderr'): Writable {
  const { symbols } = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'u64', 'u32', 'u32', 'u64'], returns: 'i64' },
    SetStdHandle: { args: ['i32', 'i64'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
  });
  const name = Buffer.from(file + '\0', 'utf16le');
  const handle = symbols.CreateFileW(ptr(name), FILE_APPEND_DATA, SHARE_READ_WRITE_DELETE, 0n, OPEN_ALWAYS, 0, 0n);
  if (Number(handle) === -1 || !symbols.SetStdHandle(stream === 'stdout' ? STD_OUTPUT_HANDLE : STD_ERROR_HANDLE, handle)) {
    throw new Error('Cannot redirect ' + stream + ' to ' + file + ' (Windows error ' + symbols.GetLastError() + ')');
  }
  const fd = fs.openSync(file, 'a');
  const output = new Writable({
    write(chunk, _encoding, done) {
      fs.writeFileSync(fd, chunk);
      done();
    },
  });
  process[stream].write = output.write.bind(output);
  return output;
}

export function enterService(words: string[]): void {
  const unit = serviceArguments(words);
  if (!unit) throw new Error('Invalid service-run arguments');
  const files = logFiles(path.join(unit.home, 'logs'), unit.logName);
  const stderr = redirect(files.errLog, 'stderr');
  const stdout = redirect(files.outLog, 'stdout');
  const logs = new Console({ stdout, stderr, ignoreErrors: false });
  Object.defineProperty(globalThis, 'console', { value: logs, configurable: true, writable: true });
  // Bun's default exception writer retains the stderr handle from process startup.
  const fatal = (reason: unknown): never => {
    logs.error(reason);
    process.exit(1);
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  process.env.MYCO_HOME = unit.home;
  process.env.PATH = servicePath(unit.folders);
  const { symbols } = dlopen('kernel32.dll', { GetConsoleProcessList: { args: ['ptr', 'u32'], returns: 'u32' } });
  const pids = new Uint32Array(1);
  const attached = symbols.GetConsoleProcessList(ptr(pids), pids.length) > 0;
  console.log(unit.role + ' starting (pid ' + process.pid + ', console ' + (attached ? 'attached' : 'detached') + ')');
  process.argv.splice(2, words.length + 1, ...unit.args);
}
