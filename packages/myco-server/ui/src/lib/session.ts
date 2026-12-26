import { postJson, SignedOutError } from './api';

/**
 * Ends the dashboard session and opens the signed-out page, for a session already over too. A sign-out that failed is
 * thrown and leaves the page as it is: the person is still signed in.
 */
export async function signOut(): Promise<void> {
  try {
    await postJson('/auth/logout');
  } catch (error) {
    if (!(error instanceof SignedOutError)) throw error;
  }
  window.location.assign('/');
}
