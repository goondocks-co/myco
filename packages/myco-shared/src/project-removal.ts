/** The most of each kind a Project's removal counts; one more says there are more. */
export const REMOVAL_COUNT_MAX = 100;

/** What keeps a Project from being removed once it is archived, and how many retired spores would stay stored out of reach. Each number stops at `REMOVAL_COUNT_MAX` + 1. */
export interface ProjectRemovalStanding {
  sessions: number;
  /** Sessions whose deletion is accepted and not finished. */
  deletions: number;
  spores: number;
  /** Runs that wait or are going. */
  runs: number;
  retiredSpores: number;
}
