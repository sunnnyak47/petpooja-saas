import React, { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api, { setAuthFailureHandler } from '../lib/api';
import { getAccessToken, setTokens, clearTokens } from '../lib/tokenStore';

const SESSION_TIMEOUT = 15 * 60 * 1000; // 15 minutes

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [loading, setLoading] = useState(true);
  const [isLocked, setIsLocked] = useState(false);
  const lastActivityRef = useRef(Date.now());

  // Update activity timestamp on any user interaction
  const touchActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
  }, []);

  const logout = useCallback(async () => {
    // Best-effort server-side logout (token blacklist). Route exists at
    // POST /api/auth/logout; run it BEFORE clearing tokens so the auth header
    // is still attached. Never let a network/timeout error block local logout.
    try { await api.post('/auth/logout', {}, { timeout: 8000 }); } catch (_) {}
    await clearTokens();
    await AsyncStorage.removeItem('auth_user').catch(() => {});
    setToken(null);
    setUser(null);
    // Batch 7: a locked session that logs out (or is force-logged-out on
    // refresh failure) must not leave isLocked=true over the login screen /
    // next user's session.
    setIsLocked(false);
    lastActivityRef.current = Date.now();
  }, []);

  // Let the API layer clear session state when a token refresh fails hard.
  useEffect(() => {
    setAuthFailureHandler(() => { logout(); });
    return () => setAuthFailureHandler(null);
  }, [logout]);

  useEffect(() => {
    (async () => {
      try {
        const storedToken = await getAccessToken();
        const storedUser = await AsyncStorage.getItem('auth_user');
        if (storedToken && storedUser) {
          setToken(storedToken);
          setUser(JSON.parse(storedUser));
        } else if (storedToken || storedUser) {
          // Half a session (token without user or vice versa) is unusable —
          // clear it instead of leaving a stale token attached to requests.
          await clearTokens();
          await AsyncStorage.removeItem('auth_user').catch(() => {});
        }
      } catch (_) {
        // Corrupt auth_user JSON: clear the whole stored session so the app
        // lands on login cleanly instead of retrying the bad parse forever.
        await clearTokens().catch(() => {});
        await AsyncStorage.removeItem('auth_user').catch(() => {});
        setToken(null);
        setUser(null);
      }
      setLoading(false);
    })();
  }, []);

  // Check timeout on app foreground
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && user) {
        const elapsed = Date.now() - lastActivityRef.current;
        if (elapsed > SESSION_TIMEOUT) {
          setIsLocked(true);
          return; // keep stale timestamp until a real unlock touches activity
        }
      }
      if (state === 'active') {
        lastActivityRef.current = Date.now();
      }
    });
    return () => subscription?.remove();
  }, [user]);

  const login = async (email, password) => {
    // Longer timeout: the backend may still be cold-starting (Render free tier).
    const res = await api.post('/auth/login', { login: email, password }, { timeout: 60000 });
    const { accessToken: t, refreshToken: rt, user: u } = res.data || {};
    if (!t || !u) throw new Error('Login failed. Please try again.');
    await setTokens({ accessToken: t, refreshToken: rt });
    await AsyncStorage.setItem('auth_user', JSON.stringify(u));
    setToken(t);
    setUser(u);
    setIsLocked(false);
    lastActivityRef.current = Date.now();
    return u;
  };

  return (
    <AuthContext.Provider value={{ user, token, loading, login, logout, isLocked, setIsLocked, touchActivity }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
