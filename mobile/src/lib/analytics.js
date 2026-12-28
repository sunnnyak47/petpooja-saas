import AsyncStorage from '@react-native-async-storage/async-storage';
import api from './api';

const EVENTS_KEY = 'analytics_events';
const BATCH_SIZE = 20;

class Analytics {
  constructor() {
    this.queue = [];
    this.sessionStart = Date.now();
  }

  track(event, properties = {}) {
    const entry = {
      event,
      properties,
      timestamp: new Date().toISOString(),
      sessionDuration: Math.floor((Date.now() - this.sessionStart) / 1000),
    };

    this.queue.push(entry);

    if (__DEV__) {
      console.log('[Analytics]', event, properties);
    }

    // Auto-flush when batch is full
    if (this.queue.length >= BATCH_SIZE) {
      this.flush();
    }
  }

  screenView(screenName) {
    this.track('screen_view', { screen: screenName });
  }

  action(actionName, details = {}) {
    this.track('user_action', { action: actionName, ...details });
  }

  async flush() {
    if (this.queue.length === 0) return;

    const events = [...this.queue];
    this.queue = [];

    // POST to the real ingestion endpoint (tenant scope is stamped from
    // the auth token server-side). On failure (offline / logged out) the
    // events are kept on-device (capped) and retried by flushStored().
    try {
      await api.post('/analytics/events', { events });
    } catch {
      try {
        const existing = await AsyncStorage.getItem(EVENTS_KEY);
        const stored = existing ? JSON.parse(existing) : [];
        stored.push(...events);
        await AsyncStorage.setItem(EVENTS_KEY, JSON.stringify(stored.slice(-500)));
      } catch {}
    }
  }

  async flushStored() {
    try {
      const existing = await AsyncStorage.getItem(EVENTS_KEY);
      const stored = existing ? JSON.parse(existing) : [];
      if (!stored.length) return;
      // Endpoint accepts max 50 per batch.
      for (let i = 0; i < stored.length; i += 50) {
        await api.post('/analytics/events', { events: stored.slice(i, i + 50) });
      }
      await AsyncStorage.removeItem(EVENTS_KEY);
    } catch {
      // Still offline/logged out — keep the on-device queue for next time.
    }
  }
}

export const analytics = new Analytics();
