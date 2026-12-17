import { decodeJwtPayload, isAuthorizedDesktopRole, isAuthorizedMutationRole } from './authValidation.js';

// Renew the ID token well before it expires so a slow network cannot turn
// the hourly Firebase expiry into a forced re-login.
const REFRESH_AHEAD_MS = 5 * 60 * 1000;
// A token verified moments ago does not need a network round-trip on every
// IPC call and worker heartbeat; re-verify at most every 15 minutes. A
// transient network failure during re-verification falls back to this cache
// while the token itself is still unexpired; an explicit revocation never does.
const VERIFY_CACHE_MS = 15 * 60 * 1000;

export function publicSession(session) {
  return session?.authenticated
    ? { authenticated: true, user: session.user, authorizedAt: session.authorizedAt }
    : { authenticated: false, user: null };
}

export function createSessionAccess({ load, save, refresh, verify, onAuthorized, now = Date.now }) {
  // A local session file is a token store, not an authorization source.
  const verifiedCache = new Map(); // idToken -> { uid, role, at }
  return async function authorize(mutation = false) {
    let session = load();
    if (!session?.authenticated || !session.idToken) return null;
    const originalToken = session.idToken;
    let payload = decodeJwtPayload(session.idToken);
    let expiresAt = payload?.exp ? payload.exp * 1000 : 0;
    if (!payload?.exp || expiresAt <= now() + REFRESH_AHEAD_MS) {
      let renewed = null;
      for (let attempt = 0; attempt < 2 && !renewed?.idToken; attempt++) {
        try { renewed = await refresh(session.refreshToken); } catch { renewed = null; }
      }
      if (renewed?.idToken) {
        // Keep the stored refresh token when a renewal omits its rotation:
        // losing it would make the next hourly expiry unrecoverable.
        session = { ...session, ...renewed, refreshToken: renewed.refreshToken || session.refreshToken };
        payload = decodeJwtPayload(session.idToken);
        expiresAt = payload?.exp ? payload.exp * 1000 : 0;
      } else if (!expiresAt || expiresAt <= now()) {
        return null;
      }
      // Refresh failed but the current token is still valid: keep using it
      // and let the next authorize call retry the renewal.
    }

    let uid, role;
    // A cached verification only counts for the identity it was verified
    // for; a session file naming a different user must re-verify live.
    const cachedEntry = verifiedCache.get(session.idToken);
    const cached = cachedEntry && cachedEntry.uid === session.user?.firebase_uid && cachedEntry.role === session.user?.role
      ? cachedEntry : null;
    if (cached && now() - cached.at <= VERIFY_CACHE_MS) {
      ({ uid, role } = cached);
    } else {
      let result = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { result = await verify(session.idToken); } catch { result = { authorized: false, transient: true }; }
        if (!result?.transient) break;
      }
      uid = result?.verifiedPayload?.uid || result?.verifiedPayload?.sub;
      role = result?.role;
      if (result?.authorized && uid && role) {
        verifiedCache.set(session.idToken, { uid, role, at: now() });
        while (verifiedCache.size > 8) verifiedCache.delete(verifiedCache.keys().next().value);
      } else if (result?.isRevoked || /revoked/i.test(result?.error || '')) {
        verifiedCache.delete(session.idToken);
        return null;
      } else if (result?.transient && cached && expiresAt > now()) {
        ({ uid, role } = cached);
      } else {
        return null;
      }
    }
    if (!uid || uid !== session.user?.firebase_uid ||
        role !== session.user?.role || !isAuthorizedDesktopRole(role) ||
        (mutation && !isAuthorizedMutationRole(role))) return null;
    // Logout while a network verification is in flight must not restore a session.
    if (load()?.idToken !== originalToken) return null;
    if (session.idToken !== originalToken && !save(session).success) return null;
    if (onAuthorized) await onAuthorized(session);
    return session;
  };
}
