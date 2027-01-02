/**
 * useOnlineStatus — true only when the API is actually reachable.
 * Combines navigator.onLine, the Electron bridge probe, and real request
 * outcomes (lib/connectivity.js): Wi-Fi up + API down now reads offline,
 * which is what drives every POS offline branch.
 */
import { useState, useEffect } from 'react'
import { getConnectivity, subscribeConnectivity } from '../lib/connectivity'

export const useOnlineStatus = () => {
  const [isOnline, setIsOnline] = useState(() => getConnectivity().online)
  useEffect(() => {
    setIsOnline(getConnectivity().online)
    return subscribeConnectivity((s) => setIsOnline(s.online))
  }, [])
  return isOnline
}
export default useOnlineStatus
