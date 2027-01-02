/**
 * @fileoverview Clears the cart, table and cached data whenever a different
 * person or outlet signs in, or someone signs out. Without this the next
 * restaurant on the device saw the previous one's open cart and figures.
 */
import { resetPOS } from '../store/slices/posSlice';

const identity = (state) => (state.auth?.user ? `${state.auth.user.id}:${state.auth.user.outlet_id || ''}` : null);

/**
 * @param {object} store - Redux store
 * @param {object} queryClient - React Query client
 * @returns {Function} unsubscribe
 */
export function resetOnSessionChange(store, queryClient) {
  let last = identity(store.getState());
  return store.subscribe(() => {
    const now = identity(store.getState());
    if (now === last) return;
    last = now;
    queryClient.clear();
    store.dispatch(resetPOS());
  });
}
