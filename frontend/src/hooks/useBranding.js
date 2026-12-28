import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';

/**
 * Hook to fetch and hold system branding settings.
 * Returns the branding object and loading state.
 */
export default function useBranding() {
  const { data: branding, isLoading } = useQuery({
    queryKey: ['public-branding'],
    queryFn: async () => {
      try {
        const res = await api.get('/auth/branding');
        return { platform_name: 'MSRM', support_whatsapp: '', support_email: '', restaurant_app_url: '', ...(res.data || {}) };
      } catch (error) {
        console.error('Failed to fetch branding:', error);
        return {
          platform_name: 'MSRM',
          support_whatsapp: '',
          support_email: '',
          restaurant_app_url: ''
        };
      }
    },
    staleTime: 1000 * 60 * 60, // 1 hour cache
    retry: 2
  });

  return {
    branding: branding || {
      platform_name: 'MSRM',
      support_whatsapp: '',
      support_email: '',
      restaurant_app_url: ''
    },
    isLoading,
    // Helper to get initials
    getPlatformInitial: () => {
      const name = branding?.platform_name || 'MSRM';
      return name.charAt(0).toUpperCase();
    }
  };
}
