// The Still Wallet browser extension (extension/ and scripts/build-extension.mjs) calls the gateway from its own origin.
// Its ID comes from the public key in extension/manifest.json, so it's the same on every install.
export const extensionOrigins = new Set(['chrome-extension://oiblhoojebphdkbhmefhbeheldljpkmp'])
