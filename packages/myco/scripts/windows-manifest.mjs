import fs from 'node:fs';

const policy = '<consoleAllocationPolicy xmlns="http://schemas.microsoft.com/SMI/2024/WindowsSettings">detached</consoleAllocationPolicy>';

// PE32+ resource directory, RT_MANIFEST / CREATEPROCESS_MANIFEST_RESOURCE_ID / language.
function applicationManifest(image) {
  const pe = image.readUInt32LE(0x3c);
  const optional = pe + 24;
  if (image.readUInt32LE(pe) !== 0x4550 || image.readUInt16LE(optional) !== 0x20b) throw new Error('Expected a PE32+ executable');
  const sections = optional + image.readUInt16LE(pe + 20);
  function offset(rva) {
    for (let i = 0; i < image.readUInt16LE(pe + 6); i++) {
      const section = sections + i * 40;
      const delta = rva - image.readUInt32LE(section + 12);
      if (delta >= 0 && delta < image.readUInt32LE(section + 16)) return image.readUInt32LE(section + 20) + delta;
    }
    throw new Error('Windows resource is outside the executable');
  }
  const root = offset(image.readUInt32LE(optional + 112 + 2 * 8));
  let directory = root;
  for (const id of [24, 1, undefined]) {
    const count = image.readUInt16LE(directory + 12) + image.readUInt16LE(directory + 14);
    const entries = Array.from({ length: count }, (_, i) => directory + 16 + i * 8)
      .filter(entry => id === undefined || image.readUInt32LE(entry) === id);
    if (entries.length !== 1) throw new Error('Expected exactly one Windows application manifest');
    directory = root + (image.readUInt32LE(entries[0] + 4) & 0x7fffffff);
  }
  const start = offset(image.readUInt32LE(directory));
  return image.subarray(start, start + image.readUInt32LE(directory + 4));
}

/** Patch only the application resource. Split chunks and the PE section offsets must stay fixed. */
export function detachWindowsConsole(image) {
  const manifest = applicationManifest(image);
  const xml = manifest.toString('latin1');
  const slots = [...xml.matchAll(/<!--[\s\S]*?-->/g)].filter(([comment]) => comment.length >= policy.length);
  const settings = /<\/(?:[\w.-]+:)?windowsSettings\s*>/g;
  if (slots.length !== 1) throw new Error('Expected one unused Windows manifest comment slot');
  const stripped = xml.replace(slots[0][0], ' '.repeat(slots[0][0].length - policy.length));
  if (stripped.includes('consoleAllocationPolicy') || [...stripped.matchAll(settings)].length !== 1) throw new Error('Expected one Windows settings element');
  const patched = stripped.replace(settings, policy + '$&');
  if (patched.length !== manifest.length) throw new Error('Windows manifest size changed');
  manifest.write(patched, 'latin1');
}

export function patchWindowsExecutable(file) {
  const image = fs.readFileSync(file);
  detachWindowsConsole(image);
  fs.writeFileSync(file, image);
}
