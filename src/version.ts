/** Package version. Kept in sync with package.json by hand (checked by a test). */
export const VERSION = '0.1.0';

/** Project URL, included in every User-Agent we send so site owners can identify us. */
export const PROJECT_URL = 'https://github.com/mayank-urnextdoor/und-agentic-browser';

/** Product token used in User-Agent strings and for robots.txt group matching. */
export const PRODUCT_TOKEN = 'und-agentic-browser';

/**
 * Honest User-Agent for HTTP-only engines. We never impersonate a desktop browser:
 * the policy of this project is to identify as an automated agent.
 */
export const DEFAULT_USER_AGENT = `${PRODUCT_TOKEN}/${VERSION} (+${PROJECT_URL})`;

/** Suffix appended to real browser engines' native User-Agent. */
export const BROWSER_UA_SUFFIX = `${PRODUCT_TOKEN}/${VERSION} (+${PROJECT_URL})`;
