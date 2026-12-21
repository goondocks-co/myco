export const RELEASE_POLICY = {
  versionPattern: '^(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)(-(alpha|beta|rc)[.](0|[1-9][0-9]*))?$',
  developmentPattern: '^0[.]0[.]0(-dev)?([+][0-9A-Za-z.-]+)?$',
  phases: { alpha: 1, beta: 2, rc: 3, stable: 4 },
  channels: { alpha: ['alpha', 'beta', 'stable'], beta: ['beta', 'stable'], stable: ['stable'] },
  order: ['major', 'minor', 'patch', 'phase', 'iteration'],
  minimumMajor: 2,
  rejectDrafts: true,
  rejectFlaggedStable: true,
  requireCompleteAssets: true,
  neverDowngrade: true,
  maximumComponent: Number.MAX_SAFE_INTEGER,
} as const;

/** Placeholder builds belong to the 2.0 source tree and update only explicitly. */
export function isDevelopmentVersion(version: string) {
  return new RegExp(RELEASE_POLICY.developmentPattern).test(version);
}

export function releaseKey(version: string) {
  const match = new RegExp(RELEASE_POLICY.versionPattern).exec(version);
  if (!match || match[0] !== version) return null;
  const phase = (match[5] ?? 'stable') as keyof typeof RELEASE_POLICY.phases;
  const values = { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]),
    phase: RELEASE_POLICY.phases[phase], iteration: Number(match[6] ?? 0) };
  if (Object.values(values).some(n => n > RELEASE_POLICY.maximumComponent)) return null;
  return { phase, key: RELEASE_POLICY.order.map(field => values[field]) };
}

type ReleaseKey = NonNullable<ReturnType<typeof releaseKey>>;

export function compareReleaseVersions(a: string, b: string) {
  const left = releaseKey(a), right = releaseKey(b);
  if (!left || !right) throw new Error('Invalid release version');
  return compareReleaseKeys(left, right);
}

export function compareReleaseKeys(left: ReleaseKey, right: ReleaseKey) {
  for (let i = 0; i < left.key.length; i++) {
    if (left.key[i] !== right.key[i]) return left.key[i]! > right.key[i]! ? 1 : -1;
  }
  return 0;
}
