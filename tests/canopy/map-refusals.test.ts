import { expect, it } from 'bun:test';
import { MAP_LIMITS, MAX_MAP_BYTES, MapArtifactError, assertMapEvidence, assertIncrementalMap, parseMapArtifact } from '@goondocks/myco-shared/canopy';

const SENTINEL = 'private-submitted-content';
const file = () => ({ path: 'src/main.ts', sha256: 'a'.repeat(MAP_LIMITS.sha256) });
const annotation = () => ({ path: 'src', annotation: 'Source', groundedIn: [file()] });
const artifact = () => ({ directories: [annotation()], domains: [{ id: 'core', title: 'Core', files: [annotation()] }] });

function message(parse: () => unknown): string {
  try { parse(); } catch (error) {
    expect(error).toBeInstanceOf(MapArtifactError);
    return (error as Error).message;
  }
  throw new Error('Expected a map refusal');
}
function check(parse: () => unknown, path: string, bound: string, received: string) {
  const text = message(parse);
  expect(text).toContain(path + ':');
  expect(text).toContain(bound);
  expect(text).toContain('received ' + received);
  expect(text).not.toContain(SENTINEL);
}

it('names uniqueness and serialized byte bounds without echoing entries', () => {
  const duplicate = artifact();
  duplicate.domains[0]!.id = SENTINEL;
  duplicate.domains.push(duplicate.domains[0]!);
  check(() => parseMapArtifact(duplicate), 'artifact.domains.1.id', `1..${MAP_LIMITS.domains}`, '2 entries with 1 unique values');
  const skeleton = artifact();
  skeleton.directories[0]!.path = SENTINEL;
  skeleton.directories.push(skeleton.directories[0]!);
  check(() => parseMapArtifact(skeleton), 'artifact.directories.1.path', `1..${MAP_LIMITS.directories}`, '2 entries with 1 unique values');
  const large = artifact();
  large.directories = Array.from({ length: MAP_LIMITS.directories }, (_, index) => ({ ...annotation(), path: `src/${index}`, groundedIn: Array.from({ length: MAP_LIMITS.groundedIn }, () => ({ ...file(), path: SENTINEL.padEnd(MAP_LIMITS.path, 'x') })) }));
  const bytes = new TextEncoder().encode(JSON.stringify(large)).byteLength;
  expect(bytes).toBeGreaterThan(MAX_MAP_BYTES);
  check(() => parseMapArtifact(large), 'artifact', `at most ${MAX_MAP_BYTES} UTF-8 bytes`, `${bytes} bytes`);
});

it('keeps submitted paths and titles out of evidence and incremental refusals', () => {
  const value = artifact();
  value.directories[0]!.path = SENTINEL;
  value.domains[0]!.title = SENTINEL;
  value.domains[0]!.files[0]!.path = SENTINEL;
  value.domains[0]!.files[0]!.groundedIn = [{ path: SENTINEL, sha256: file().sha256 }];
  check(() => assertMapEvidence(value, [file()], new Set()), 'artifact.domains.0.files.0.path', 'one admitted source file', `string length ${SENTINEL.length}`);
  const files = [{ path: SENTINEL, sha256: file().sha256 }];
  value.domains[0]!.files[0]!.groundedIn = [file()];
  check(() => assertMapEvidence(value, files, new Set([SENTINEL])), 'artifact.domains.0.files.0.groundedIn', 'at least 1 reference', '0 matching references');
  value.domains[0]!.files[0]!.groundedIn = files;
  value.directories[0]!.path = 'missing/' + SENTINEL;
  check(() => assertMapEvidence(value, files, new Set([SENTINEL])), 'artifact.directories.0.path', 'one directory or file', `string length ${value.directories[0]!.path.length}`);
  value.directories[0]!.path = SENTINEL;
  value.directories[0]!.groundedIn = [{ path: SENTINEL, sha256: 'b'.repeat(MAP_LIMITS.sha256) }];
  check(() => assertMapEvidence(value, files, new Set([SENTINEL])), 'artifact.directories.0.groundedIn.0', '1 grounding matching verified source', '0 verified matches');
  const after = structuredClone(value);
  after.domains[0]!.title = 'Changed';
  check(() => assertIncrementalMap(value, after, new Set()), 'artifact.domains.0', '0 changes', 'a changed or missing object');
  after.domains = value.domains;
  after.directories = [];
  check(() => assertIncrementalMap(value, after, new Set()), 'artifact.directories.0', '0 changes', 'a changed or missing object');
});
