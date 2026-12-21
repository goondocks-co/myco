import fs from 'node:fs';

const policy = '<consoleAllocationPolicy xmlns="http://schemas.microsoft.com/SMI/2024/WindowsSettings">detached</consoleAllocationPolicy>';

const DOS_PE_OFFSET = 0x3c;
const PE_SIGNATURE = 0x4550;
const PE32_PLUS = 0x20b;
const COFF = { sectionCount: 6, optionalSize: 20, optionalHeader: 24 };
const DATA_DIRECTORY = { start: 112, resourceIndex: 2, entrySize: 8 };
const SECTION = { size: 40, virtualAddress: 12, rawSize: 16, rawOffset: 20 };
const RESOURCE = { namedCount: 12, idCount: 14, entries: 16, entrySize: 8, target: 4, offsetMask: 0x7fffffff, dataSize: 4 };
const RT_MANIFEST = 24;
const CREATEPROCESS_MANIFEST_RESOURCE_ID = 1;
const ANY_LANGUAGE = undefined;

function applicationManifest(image) {
  const pe = image.readUInt32LE(DOS_PE_OFFSET);
  const optional = pe + COFF.optionalHeader;
  if (image.readUInt32LE(pe) !== PE_SIGNATURE || image.readUInt16LE(optional) !== PE32_PLUS) throw new Error('Expected a PE32+ executable');
  const sections = optional + image.readUInt16LE(pe + COFF.optionalSize);
  function offset(rva) {
    for (let i = 0; i < image.readUInt16LE(pe + COFF.sectionCount); i++) {
      const section = sections + i * SECTION.size;
      const delta = rva - image.readUInt32LE(section + SECTION.virtualAddress);
      if (delta >= 0 && delta < image.readUInt32LE(section + SECTION.rawSize)) return image.readUInt32LE(section + SECTION.rawOffset) + delta;
    }
    throw new Error('Windows resource is outside the executable');
  }
  const root = offset(image.readUInt32LE(optional + DATA_DIRECTORY.start + DATA_DIRECTORY.resourceIndex * DATA_DIRECTORY.entrySize));
  let directory = root;
  for (const id of [RT_MANIFEST, CREATEPROCESS_MANIFEST_RESOURCE_ID, ANY_LANGUAGE]) {
    const count = image.readUInt16LE(directory + RESOURCE.namedCount) + image.readUInt16LE(directory + RESOURCE.idCount);
    const entries = Array.from({ length: count }, (_, i) => directory + RESOURCE.entries + i * RESOURCE.entrySize)
      .filter(entry => id === ANY_LANGUAGE || image.readUInt32LE(entry) === id);
    if (entries.length !== 1) throw new Error('Expected exactly one Windows application manifest');
    directory = root + (image.readUInt32LE(entries[0] + RESOURCE.target) & RESOURCE.offsetMask);
  }
  const start = offset(image.readUInt32LE(directory));
  return image.subarray(start, start + image.readUInt32LE(directory + RESOURCE.dataSize));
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
