// Where the Still server (/api and the Monero proxy) lives. The site calls its own origin.
// The browser extension runs from chrome-extension://, so its build sets this to https://stillwallet.net.
// Read lazily: the server imports networks.ts too, where there's no location.
declare const __STILL_GATEWAY__: string | undefined
const extensionGateway = typeof __STILL_GATEWAY__ === 'string' ? __STILL_GATEWAY__ : ''

export const gatewayOrigin = () => extensionGateway || location.origin

/** A gateway path as a URL fetch can use from this page. */
export const api = (path: string) => extensionGateway ? extensionGateway + path : path
