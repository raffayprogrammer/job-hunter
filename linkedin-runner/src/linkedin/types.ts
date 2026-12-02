/**
 * The vocabulary shared between the engine and whatever drives LinkedIn.
 */

export type SessionState =
  | { state: 'ok' }
  | { state: 'logged_out'; detail?: string }
  | { state: 'challenge'; detail: string }
  | { state: 'blocked'; detail: string }
  | { state: 'error'; detail: string };

export function describeSession(s: SessionState): string {
  switch (s.state) {
    case 'ok': return 'Session is live.';
    case 'logged_out': return 'LinkedIn session is logged out. Run `npm run login` to sign in again.';
    case 'challenge': return `LinkedIn is showing a verification challenge: ${s.detail} Resolve it in the browser window, then resume.`;
    case 'blocked': return `LinkedIn is restricting this account: ${s.detail}`;
    case 'error': return `Session could not be established: ${s.detail}`;
  }
}

/**
 * 'uncertain' is deliberate. A click resolving is not proof the action landed;
 * when the page cannot confirm the result we say so rather than recording a
 * success nobody observed.
 */
export type ActionStatus = 'posted' | 'failed' | 'uncertain' | 'skipped';

export type ReactionType = 'like' | 'celebrate' | 'support' | 'insightful' | 'love';

export interface ActionResult {
  status: ActionStatus;
  detail: string;
  durationMs: number;
  /** What actually went out — may differ from what was asked if the picker would not open. */
  reactionType?: ReactionType;
  locatorStrategy?: string;
  artifactPath?: string;
  /** Who LinkedIn attributed it to, as read back from the page. Unset = the signed-in person. */
  actedAs?: string;
}

export interface DiscoveredPost {
  urn: string;
  url: string;
  text: string;
  mediaType: string;
  postedRelative: string;
  postedAtEst: string | null;
  reactionsCount: number | null;
  commentsCount: number | null;
  topic: string;
  /** The company reshared someone else's post rather than writing it. */
  isRepost: boolean;
  /** Photos (and article thumbnails) in the post, for the comment writer to look at. */
  imageUrls: string[];
}

export interface SearchResult {
  url: string;
  slug: string;
  name: string;
  industry: string | null;
  location: string | null;
  followers: number | null;
  tagline: string | null;
  /** The card's text as read, line by line — for `try-search --raw`. */
  rawLines: string[];
}

export interface CompanyProfile {
  name: string;
  industry: string | null;
  employeeRange: string | null;
  headquarters: string | null;
  overview: string;
  followers: number | null;
  /** Already following this company when the page loaded. */
  following: boolean | null;
}

/**
 * LinkedIn put a wall up — captcha, restriction notice, auth wall. The caller
 * must stop and surface it, never retry into it.
 */
export class LinkedInBlockedError extends Error {
  constructor(message: string, readonly sessionState?: SessionState) {
    super(message);
    this.name = 'LinkedInBlockedError';
  }
}
