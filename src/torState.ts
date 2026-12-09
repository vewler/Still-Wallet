/** Whether Tor mode is on right now. tor.ts keeps it up to date; it lives here so code that only needs to know doesn't pull in the routing. */
export const torState = { on: false }
