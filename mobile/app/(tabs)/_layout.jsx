import { Tabs, router, usePathname } from 'expo-router';
import { useEffect } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { View, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import Animated, { useSharedValue, useAnimatedStyle, withSpring } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../src/context/AuthContext';
import { useTheme } from '../../src/context/ThemeContext';
import { useRealtimeOrders } from '../../src/hooks/useRealtimeOrders';
import { useNotifications } from '../../src/hooks/useNotifications';
import { SyncStatusBar } from '../../src/components/SyncStatusBar';
import { NotificationBanner } from '../../src/components/NotificationBanner';
import { visibleTabNames, canAccessGuardedRoute, landingRouteForRole } from '../../src/lib/roles';

// Safe haptics import — gracefully degrades when expo-haptics is absent
let Haptics = null;
try {
  Haptics = require('expo-haptics');
} catch (_) {}

function triggerHapticLight() {
  try {
    if (Haptics) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    }
  } catch (_) {}
}

// Soft accent-tinted background for the active tab icon (theme + tenant-brand
// aware — mirrors the web app's indigo-50 hover/active state).
function softTint(hex, alpha = 0.12) {
  let h = String(hex || '#6366f1').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

// Wraps each tab button so we can fire haptics on press
function HapticTabButton(props) {
  const { onPress, children, style, accessibilityState } = props;
  return (
    <TouchableOpacity
      // flex:1 makes each tab share the bar width evenly. Without it the button
      // shrinks to its content and all tabs cram into the left.
      style={[{ flex: 1, alignItems: 'center', justifyContent: 'center' }, style]}
      onPress={(e) => {
        triggerHapticLight();
        if (onPress) onPress(e);
      }}
      activeOpacity={0.75}
      accessibilityState={accessibilityState}
    >
      {children}
    </TouchableOpacity>
  );
}

function TabIcon({ name, focusedName, color, focused }) {
  const { colors } = useTheme();
  const scale = useSharedValue(1);

  useEffect(() => {
    if (focused) {
      scale.value = withSpring(1.18, { damping: 10, stiffness: 300 }, () => {
        scale.value = withSpring(1, { damping: 14, stiffness: 280 });
      });
    }
  }, [focused]);

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  return (
    <Animated.View
      style={[
        styles.iconWrap,
        focused && { backgroundColor: softTint(colors.accent) },
        animStyle,
      ]}
    >
      <Ionicons name={focused ? focusedName : name} size={22} color={color} />
    </Animated.View>
  );
}

function RealtimeBridge() {
  useRealtimeOrders(); // WebSocket — silently reconnects, invalidates queries on events
  return null;
}

function NotificationBridge() {
  const { foregroundNotification, dismissNotification } = useNotifications();
  return (
    <NotificationBanner
      notification={foregroundNotification}
      onDismiss={dismissNotification}
    />
  );
}

export default function TabLayout() {
  const { user, loading } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (!loading && !user) router.replace('/login');
  }, [user, loading]);

  // Batch 7 Track A deep-link guard: hidden tabs stayed reachable by URL for
  // every role (kitchen could open /billing). Guard only Track A routes here;
  // other screens keep their existing shaping. Backend RBAC remains final.
  const pathname = usePathname();
  useEffect(() => {
    if (!loading && user && !canAccessGuardedRoute(user.role, pathname)) {
      router.replace(landingRouteForRole(user.role));
    }
  }, [user, loading, pathname]);
  if (!user) return null;

  // Bottom tabs follow the server-assigned role (kitchen sees KOT first,
  // waiter sees tables, delivery sees deliveries). Hidden screens stay
  // registered for deep links; the backend enforces real permissions.
  const visibleTabs = visibleTabNames(user.role);
  const tabHref = (name) => (visibleTabs.includes(name) ? undefined : null);

  // On phones with a home indicator / nav bar: add inset so labels never
  // overlap the system gesture zone. Minimum 8 px even on flat-bottomed devices.
  const bottomInset = Math.max(insets.bottom, Platform.OS === 'android' ? 8 : 0);
  const TAB_HEIGHT = 60 + bottomInset;

  return (
    <>
      <RealtimeBridge />
      <NotificationBridge />
      <SyncStatusBar />
      <Tabs
        screenOptions={{
          headerShown: false,
          // NOTE: no custom tabBarButton — react-navigation's default button
          // distributes tabs evenly (flex:1 each). A custom TouchableOpacity
          // button collapsed each tab to content width and crammed them left.
          tabBarStyle: {
            backgroundColor: colors.tabBar,
            borderTopColor: colors.border,
            borderTopWidth: 1,
            height: TAB_HEIGHT,
            paddingBottom: bottomInset + 6,
            paddingTop: 8,
            elevation: 0,
            shadowColor: colors.text,
            shadowOpacity: 0.06,
            shadowRadius: 12,
            shadowOffset: { width: 0, height: -2 },
          },
          // Brand accent (tenant-overridable) drives the active tab tint.
          tabBarActiveTintColor: colors.tabActive,
          tabBarInactiveTintColor: colors.tabInactive,
          tabBarLabelStyle: {
            fontSize: 10,
            fontWeight: '700',
            letterSpacing: 0,
            marginTop: 2,
          },
          // Never wrap/clip the label — keep it on one line, sized to fit.
          tabBarItemStyle: { paddingHorizontal: 2 },
          tabBarAllowFontScaling: false,
        }}
      >
        <Tabs.Screen
          name="dashboard"
          options={{
            href: tabHref('dashboard'),
            title: 'Dashboard',
            tabBarIcon: ({ color, focused }) => (
              <TabIcon
                name="grid-outline"
                focusedName="grid"
                color={color}
                focused={focused}
              />
            ),
          }}
        />
        <Tabs.Screen
          name="tables"
          options={{
            href: tabHref('tables'),
            title: 'Tables',
            tabBarIcon: ({ color, focused }) => (
              <TabIcon
                name="restaurant-outline"
                focusedName="restaurant"
                color={color}
                focused={focused}
              />
            ),
          }}
        />
        <Tabs.Screen
          name="orders"
          options={{
            href: tabHref('orders'),
            title: 'Orders',
            tabBarIcon: ({ color, focused }) => (
              <TabIcon
                name="receipt-outline"
                focusedName="receipt"
                color={color}
                focused={focused}
              />
            ),
          }}
        />
        <Tabs.Screen
          name="menu-items"
          options={{
            href: tabHref('menu-items'),
            title: 'Menu',
            tabBarIcon: ({ color, focused }) => (
              <TabIcon
                name="fast-food-outline"
                focusedName="fast-food"
                color={color}
                focused={focused}
              />
            ),
          }}
        />
        <Tabs.Screen
          name="inventory"
          options={{
            href: tabHref('inventory'),
            title: 'Inventory',
            tabBarIcon: ({ color, focused }) => (
              <TabIcon
                name="layers-outline"
                focusedName="layers"
                color={color}
                focused={focused}
              />
            ),
          }}
        />
        <Tabs.Screen
          name="more"
          options={{
            href: tabHref('more'),
            title: 'More',
            tabBarIcon: ({ color, focused }) => (
              <TabIcon
                name="ellipsis-horizontal-circle-outline"
                focusedName="ellipsis-horizontal-circle"
                color={color}
                focused={focused}
              />
            ),
          }}
        />
        {/* Hidden screens — registered but not shown in tab bar */}
        <Tabs.Screen
          name="pos"
          options={{
            title: 'POS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="billing"
          options={{
            title: 'BILLING',
            href: null,
          }}
        />
        <Tabs.Screen
          name="purchase-orders"
          options={{
            title: 'PURCHASE',
            href: null,
          }}
        />
        <Tabs.Screen
          name="reports"
          options={{
            title: 'REPORTS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="kot"
          options={{
            title: 'Kitchen',
            href: tabHref('kot'),
            tabBarIcon: ({ color, focused }) => (
              <TabIcon name="flame-outline" focusedName="flame" color={color} focused={focused} />
            ),
          }}
        />
        <Tabs.Screen
          name="staff"
          options={{
            title: 'STAFF',
            href: null,
          }}
        />
        <Tabs.Screen
          name="reservations"
          options={{
            title: 'RESERVATIONS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="customers"
          options={{
            title: 'CUSTOMERS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="delivery-orders"
          options={{
            title: 'Delivery',
            href: tabHref('delivery-orders'),
            tabBarIcon: ({ color, focused }) => (
              <TabIcon name="bicycle-outline" focusedName="bicycle" color={color} focused={focused} />
            ),
          }}
        />
        <Tabs.Screen
          name="expenses"
          options={{
            title: 'EXPENSES',
            href: null,
          }}
        />
        <Tabs.Screen
          name="eod"
          options={{
            title: 'EOD',
            href: null,
          }}
        />
        <Tabs.Screen
          name="offers"
          options={{
            title: 'OFFERS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="recipe-manager"
          options={{
            title: 'RECIPE MANAGER',
            href: null,
          }}
        />
        <Tabs.Screen
          name="multi-branch"
          options={{
            title: 'MULTI-BRANCH',
            href: null,
          }}
        />
        <Tabs.Screen
          name="gst-reports"
          options={{
            title: 'GST REPORTS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="cctv-feed"
          options={{
            title: 'CCTV FEED',
            href: null,
          }}
        />
        <Tabs.Screen
          name="waste-log"
          options={{
            title: 'WASTE LOG',
            href: null,
          }}
        />
        <Tabs.Screen
          name="staff-chat"
          options={{
            title: 'STAFF CHAT',
            href: null,
          }}
        />
        <Tabs.Screen
          name="documents"
          options={{
            title: 'DOCUMENTS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="menu-analytics"
          options={{
            title: 'MENU ANALYTICS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="loyalty-crm"
          options={{
            title: 'LOYALTY & CRM',
            href: null,
          }}
        />
        <Tabs.Screen
          name="qr-codes"
          options={{
            title: 'QR CODES',
            href: null,
          }}
        />
        <Tabs.Screen
          name="credit-notes"
          options={{
            title: 'CREDIT NOTES',
            href: null,
          }}
        />
        <Tabs.Screen
          name="integrations"
          options={{
            title: 'INTEGRATIONS',
            href: null,
          }}
        />
        <Tabs.Screen
          name="aggregator-reconciliation"
          options={{
            title: 'PAYOUT RECON',
            href: null,
          }}
        />
        <Tabs.Screen
          name="central-kitchen"
          options={{
            title: 'CENTRAL KITCHEN',
            href: null,
          }}
        />
        <Tabs.Screen
          name="assistant"
          options={{
            title: 'ASSISTANT',
            href: null,
          }}
        />
        <Tabs.Screen
          name="devices-security"
          options={{
            title: 'DEVICES & SECURITY',
            href: null,
          }}
        />
        <Tabs.Screen name="fraud" options={{ title: 'FRAUD & RISK', href: null }} />
        <Tabs.Screen name="accounting" options={{ title: 'ACCOUNTING', href: null }} />
        <Tabs.Screen name="rostering" options={{ title: 'ROSTERING', href: null }} />
        <Tabs.Screen name="festival" options={{ title: 'FESTIVAL MODE', href: null }} />
        <Tabs.Screen name="dynamic-pricing" options={{ title: 'DYNAMIC PRICING', href: null }} />
        <Tabs.Screen name="settlements" options={{ title: 'SETTLEMENTS', href: null }} />
        <Tabs.Screen name="payroll" options={{ title: 'PAYROLL', href: null }} />
        <Tabs.Screen name="budgets" options={{ title: 'BUDGETS', href: null }} />
        <Tabs.Screen name="fixed-assets" options={{ title: 'FIXED ASSETS', href: null }} />
        <Tabs.Screen name="invoicing" options={{ title: 'TAX INVOICES', href: null }} />
        <Tabs.Screen name="promo-codes" options={{ title: 'PROMO CODES', href: null }} />
        <Tabs.Screen name="business-health" options={{ title: 'BUSINESS HEALTH', href: null }} />
        <Tabs.Screen name="advanced-reports" options={{ title: 'ADVANCED REPORTS', href: null }} />
        <Tabs.Screen name="prep-time" options={{ title: 'PREP-TIME ANALYTICS', href: null }} />
        <Tabs.Screen name="channel-analytics" options={{ title: 'CHANNEL ANALYTICS', href: null }} />
        <Tabs.Screen name="auto-86" options={{ title: 'AUTO-86 BOARD', href: null }} />
        <Tabs.Screen name="ondc" options={{ title: 'ONDC', href: null }} />
        <Tabs.Screen name="leads" options={{ title: 'LEADS', href: null }} />
      </Tabs>
    </>
  );
}

const styles = StyleSheet.create({
  iconWrap: {
    width: 34,
    height: 30,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
