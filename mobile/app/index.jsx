import { Redirect } from 'expo-router';
import { View, ActivityIndicator } from 'react-native';
import { useAuth } from '../src/context/AuthContext';
import { landingRouteForRole } from '../src/lib/roles';

/**
 * Entry gate. One staff login for everyone; the landing surface is derived
 * from the server-assigned role (owner -> owner home, manager/cashier -> POS
 * dashboard, waiter -> tables, kitchen -> KOT board, delivery -> deliveries).
 * No mode picker, no customer login - customers use QR guest ordering.
 */
export default function Index() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#f8fafc' }}>
        <ActivityIndicator size="large" color="#2563eb" />
      </View>
    );
  }

  if (!user) return <Redirect href="/login" />;
  return <Redirect href={landingRouteForRole(user.role)} />;
}
