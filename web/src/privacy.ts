/**
 * The privacy line the spec requires (§ End-to-end encryption): what the relay and Google still learn. Exported so a
 * test holds its words.
 */
export const PRIVACY_RELAY =
  "Through the BotMaker relay, the picture, the questions, your answers and the pairing code are end-to-end " +
  "encrypted between this phone and your PC. The relay still sees which PC and which phone connect, their IP " +
  "addresses, when, and how much data passes. When a run asks a question, Google (Firebase Cloud Messaging) " +
  "learns that this phone is woken, and when; never what is asked.";
/** Under the connections a relay PC can be forgotten from (✕): what a forgotten PC still leaves here. */
export const FORGET_KEEPS =
  "Until the relay confirms, this phone keeps what it needs to stop notifications (at most 7 days).";
/** Said only in a browser: the page itself comes from the relay, unlike the app's own bundled copy. */
export const PRIVACY_BROWSER =
  "In a browser, this page is served by the relay, so you trust the relay with the code and key in the link. " +
  "The BotMaker app runs its own copy and does not.";
