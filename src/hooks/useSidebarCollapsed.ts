import { useState, useEffect, useCallback } from 'react';

const SIDEBAR_STORAGE_KEY = 'livralink_sidebar_collapsed';
const SIDEBAR_SYNC_EVENT = 'livralink:sidebar-collapsed-changed';

const readStoredCollapsed = (): boolean => {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

export function useSidebarCollapsed() {
  const [isCollapsed, setIsCollapsed] = useState<boolean>(readStoredCollapsed);

  useEffect(() => {
    const handleSync = () => {
      setIsCollapsed(readStoredCollapsed());
    };
    window.addEventListener('storage', handleSync);
    window.addEventListener(SIDEBAR_SYNC_EVENT, handleSync);
    return () => {
      window.removeEventListener('storage', handleSync);
      window.removeEventListener(SIDEBAR_SYNC_EVENT, handleSync);
    };
  }, []);

  const setCollapsed = useCallback((next: boolean) => {
    setIsCollapsed(next);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? 'true' : 'false');
      } catch {}
      window.dispatchEvent(new Event(SIDEBAR_SYNC_EVENT));
    }
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed(!readStoredCollapsed());
  }, [setCollapsed]);

  return { isCollapsed, setCollapsed, toggleCollapsed };
}
