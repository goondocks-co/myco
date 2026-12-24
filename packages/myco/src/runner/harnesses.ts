/**
 * Every harness a worker can drive, and the facts that differ between them.
 *
 * Each harness's manifest declares them (its `runner:` block, generated into
 * `harnesses.generated.ts` and myco-shared); this module types them and reads
 * them. Detection, the three drivers and `myco doctor` all read this one table,
 * so a fact about a harness is stated once, in its manifest. The facts that differ:
 *
 * - **`binary`** — what to look for on PATH.
 * - **`launch`** — three shapes, not two. A harness may speak the protocol
 *   through its own binary (`opencode acp`), through no
 *   protocol at all so a native driver reads its own stream (Claude Code,
 *   Codex), or through a sidecar binary its vendor ships separately.
 * - **`credential`** — where the harness keeps its login. Detection reads a
 *   file or asks the binary; it never asks the network, and a registry entry
 *   never answers it, so the probe is always of the tool itself.
 * - **`isolation`** — how a per-run configuration becomes the harness's ONLY
 *   source of tools. This differs per harness and only one of the three is
 *   airtight, which is why it is a field rather than one rule applied thrice.
 * - **`asking`** — how a harness is made to ask before a call, so the run's
 *   grant decides every call a protocol driver is asked about, or what bounds a
 *   run where the harness never asks. A harness whose own configuration would
 *   approve a run's calls unasked, and that a run cannot be given a
 *   configuration of its own, is offered by no worker.
 * - **`accounting`** — the reported format, launch fallback, provider decoding
 *   and token coverage a driver reads for the run's accounting.
 * - **`sourceGit`** — whether a source run's shell commands reach the run's
 *   own `git`, so the grant offers Git reads only where they can be held to
 *   reads of the checkout.
 * - **`steps`** — how each of its calls reads as a step of a run's step log
 *   (`steps.ts`): the step's kind and the input fields its target is read from.
 */

import path from 'node:path';
import { expandHome } from '../paths/home.js';
import { DRIVABLE_HARNESSES, canOfferHarness, type Asking, type ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import { HARNESS_FACTS } from './harnesses.generated.js';
import type { StepKind } from '@goondocks/myco-shared/worker-steps';

/** How a harness is started so it speaks the agent protocol, or that it does not speak it at all. */
export type LaunchShape =
  | { kind: 'native' }
  | { kind: 'subcommand'; args: readonly string[] }
  | { kind: 'sidecar'; binary: string };

/**
 * Where a harness keeps its login, and how a probe reads it without printing it. A file marked `oneAtATime` is renewed in
 * place by the harness, so everything on the machine that starts the harness on it takes turns (`sign-in-turns.ts`).
 */
export type CredentialProbe =
  | { kind: 'file'; path: string; requires: readonly string[]; oneAtATime?: boolean }
  | { kind: 'command'; args: readonly string[] };

/**
 * How a per-run configuration becomes the harness's only tool source.
 *
 * `flag` is airtight: the harness is told to use this configuration and ignore
 * every other. `home` is airtight for the TOOL surface, by giving the harness a
 * configuration directory of its own: what the machine configured is carried
 * into it, its login included, and the servers it configured are not, so no
 * server but the run's is in reach. What a home does not isolate is the rest of
 * that configuration, which flows into a run queued from elsewhere, so a driver
 * that redirects a home pins what a queued run cannot inherit. `additive` is
 * neither: the run's servers are added to whatever the harness already has, and
 * a worker cannot make that exclusive from outside.
 */
export type Isolation =
  | { kind: 'flag'; args: readonly string[] }
  | { kind: 'home'; env: string }
  | { kind: 'additive' };

export type { Asking } from '@goondocks/myco-shared/execution-profile';

/**
 * Whether a source run on this harness may read Git history. `shim`: the
 * harness runs a shell command with the run's own `git` first on its PATH, so
 * the run is granted Git read commands. `none`: it does not, and a source run
 * reads its checkout through its file tools alone.
 */
export type SourceGit = 'shim' | 'none';

export interface HarnessAccounting {
  reported: 'claude-stream' | 'codex-session' | 'acp-session';
  modelSources: readonly string[];
  launchFallback: 'none' | 'resolved-config';
  primarySources?: readonly string[];
  modelVariants?: readonly { suffix: string; context: '1m' }[];
  zeroDollars?: 'reported' | 'unavailable';
  provider: { kind: 'environment'; default: string; selectors: readonly { variable: string; provider: string }[]; unknownIfSet: readonly string[] } | { kind: 'fixed'; id: string } | { kind: 'session-config'; default: string } | { kind: 'model-prefix' } | { kind: 'unavailable' };
  tokenScope: 'attempt' | 'unverified';
  lastResponseVersions?: readonly string[];
}

/** Which field of a listed entry holds each fact a catalog keeps of a model, as a dotted path (`a[].b` reads every entry's `b`). */
export interface CatalogFields { id: string; label?: string; isDefault?: string; resolvesTo?: string; upgrade?: string; efforts?: string }

/**
 * How a worker lists the models a harness can run (`models.ts`): one id per line of a command's output, or the answer
 * to messages sent on its standard input, followed page by page where `page` names the answer's cursor and where the
 * last message sent takes it. `provider: id-prefix` names each model's provider as its id's first segment.
 */
export type ModelListing =
  | { kind: 'command'; args: readonly string[]; format: 'lines'; provider?: 'id-prefix' }
  | {
    kind: 'exchange'; args: readonly string[];
    send: readonly Readonly<Record<string, unknown>>[];
    answer: { where: Readonly<Record<string, string | number>>; list: string };
    page?: { cursor: string; param: string };
    fields: CatalogFields; provider?: 'id-prefix';
  };

/** How a call reads as a step: matched by its tool's exact name, a prefix of it, or the harness's own category for it. */
export interface StepRule {
  tool?: string;
  toolPrefix?: string;
  category?: string;
  kind: StepKind;
  /** Dotted paths into the call's input, in order; the first holding text is the step's target. */
  target: readonly string[];
  /** What the call did, in a reader's words, where its kind and target do not say. */
  words?: string;
}

/** How a call of the harness's own protocol names one of Myco's tools: by a name with `{tool}` in it, or by its input. */
export interface MycoCallNames {
  names: readonly string[];
  input?: { server: string; tool: string };
}

/** What a start that names a login other than the machine's is given, and what it is kept from (`drivers/named-login.ts`). */
export interface NamedLogin {
  omitInherited: readonly string[];
  env?: Readonly<Record<string, string>>;
  /** The folders it has of its own, by the variable that names each. */
  folders?: Readonly<Record<string, string>>;
  /** Settings that outrank any other the harness reads. */
  config?: Readonly<Record<string, unknown>>;
}

export interface Harness {
  id: string;
  name: string;
  /** False where the manifest says nothing offers it: it has a driver, and no detection, offer or run reaches it. */
  offered: boolean;
  signInHint: { default: string; darwin?: string };
  /** Retry a first login failure before any tool call after a passing readiness check. */
  retryFirstLoginMissing?: boolean;
  binary: string;
  /** Machine variables excluded from both login probes and launches: a name, or a prefix ending in `*`. */
  omitInherited?: readonly string[];
  /** What keeps the person's own sign-in and provider out of a start that names a login other than the machine's. */
  namedLogin?: NamedLogin;
  launch: LaunchShape;
  credential: CredentialProbe;
  isolation: Isolation;
  /** The files of a run's own configuration directory that can hold a credential. */
  runHomeFiles?: readonly string[];
  asking: Asking;
  sourceGit: SourceGit;
  accounting: HarnessAccounting;
  steps: readonly StepRule[];
  /** What a step names its call by: the harness's tool name, or its own category of the call where names are free text. */
  stepTool: 'name' | 'category';
  /** Shapes of stream records its driver does not read that never carry a call, so they are not counted as unrecognized. */
  notSteps: readonly string[];
  /** How its calls name Myco's tools, where no rule matches them by name. */
  mycoCalls?: MycoCallNames;
  profile: ProfileCapability;
  /** How a worker lists the models it can run; absent where it lists none. */
  models?: ModelListing;
}

/** What a harness's manifest declares of how a worker runs it (`runner.worker`): all but what the shared tables hold. */
export type HarnessFacts = Omit<Harness, 'profile' | 'asking' | 'offered'> & { modelSetting: ProfileCapability['model'] };

/**
 * Every harness that has a driver, from the manifests: how a worker runs it (`harnesses.generated.ts`), and whether it
 * is offered, how it is held to a run's grant and its efforts (`DRIVABLE_HARNESSES`).
 */
const DRIVABLE: readonly Harness[] = HARNESS_FACTS.map(({ modelSetting, ...facts }) => {
  const { offered, asking, efforts } = DRIVABLE_HARNESSES[facts.id]!;
  return { ...facts, offered, asking, profile: { model: modelSetting, efforts } };
});

/** Every harness a worker looks for on a machine, in the order it ranks them: those the manifests offer. */
export const HARNESSES: readonly Harness[] = DRIVABLE.filter((harness) => harness.offered);

const BY_ID = new Map(DRIVABLE.map((h) => [h.id, h]));

/** Whether a worker may offer this harness: its manifest offers it, and a run on it is held to its grant or its sandbox. */
export function offerable(harness: Harness): boolean {
  return harness.offered && canOfferHarness(harness.asking);
}

/** The environment without the variables a harness never inherits, each a name or a prefix ending in `*`. */
export function withoutOmitted(env: NodeJS.ProcessEnv, omitted: readonly string[] = []): NodeJS.ProcessEnv {
  const prefixes = omitted.filter((name) => name.endsWith('*')).map((name) => name.slice(0, -1));
  const endings = omitted.filter((name) => name.startsWith('*')).map((name) => name.slice(1));
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !omitted.includes(name) && !prefixes.some((prefix) => name.toUpperCase().startsWith(prefix)) && !endings.some((ending) => name.toUpperCase().endsWith(ending))));
}

/** The harness this id names, offered or not, or null when there is no driver by that name. */
export function harnessById(id: string): Harness | null {
  return BY_ID.get(id) ?? null;
}

/** The login file resolved under the environment that launches the harness. */
export function credentialFile(harness: Harness, env: NodeJS.ProcessEnv = process.env): string | null {
  const probe = harness.credential;
  if (probe.kind === 'command') return null;
  const configuredHome = harness.isolation.kind === 'home' ? env[harness.isolation.env]?.trim() : undefined;
  return configuredHome
    ? path.join(path.resolve(expandHome(configuredHome, env.HOME)), path.basename(probe.path))
    : expandHome(probe.path, env.HOME);
}
