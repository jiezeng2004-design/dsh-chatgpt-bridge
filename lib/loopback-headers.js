import { normalizeSocketHostname } from './config.js';
export function isLoopbackHostHeader(host) {
    return host !== undefined && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host);
}
export function isLoopbackOriginHeader(origin) {
    if (origin === undefined || origin === '')
        return false;
    try {
        const host = normalizeSocketHostname(new URL(origin).hostname).toLowerCase();
        return host === '127.0.0.1' || host === 'localhost' || host === '::1';
    }
    catch {
        return false;
    }
}
