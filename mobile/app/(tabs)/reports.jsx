/**
 * Reports Screen — Bloomberg/Robinhood-style analytics
 * Expo 54 · RN 0.81 · Reanimated 4 · react-native-svg 15 · FlashList 2
 */

import React, {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
} from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  RefreshControl,
  TouchableOpacity,
  Dimensions,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withDelay,
  withSpring,
  Easing,
  FadeInDown,
} from 'react-native-reanimated';
import Svg, {
  Path,
  Defs,
  LinearGradient as SvgLinearGradient,
  Stop,
  Rect,
  Circle,
  G,
  Text as SvgText,
  Line,
} from 'react-native-svg';
import { useReports } from '../../src/hooks/useApi';
import { useCurrency } from '../../src/hooks/useCurrency';
import { useTheme } from '../../src/context/ThemeContext';

// ─── Constants ────────────────────────────────────────────────────────────────

const { width: SCREEN_W } = Dimensions.get('window');
const CHART_H = 200;
const CHART_PADDING_L = 48;
const CHART_PADDING_R = 16;
const CHART_PADDING_T = 16;
const CHART_PADDING_B = 32;
const CHART_W = SCREEN_W - 32; // card padding

const RANGES = ['Today', '7D', '30D', '3M'];
// Backend GET /reports/summary only understands 1d/7d/30d/90d — an unknown key
// silently defaults to 7d, so 'today'/'3m' quietly returned the wrong window.
const RANGE_MAP = { Today: '1d', '7D': '7d', '30D': '30d', '3M': '90d' };

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Convert a #rgb / #rrggbb color into its {r,g,b} components so we can build
// theme-aware rgba() strings (e.g. accent-tinted chart gradients / heatmap).
function hexToRgb(hex) {
  let h = String(hex || '#000000').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const int = parseInt(h, 16);
  return { r: (int >> 16) & 255, g: (int >> 8) & 255, b: int & 255 };
}

function fmt(n, sym = '') {
  if (!n) return `${sym}0`;
  const num = parseFloat(n);
  if (num >= 100000) return `${sym}${(num / 100000).toFixed(1)}L`;
  if (num >= 1000) return `${sym}${(num / 1000).toFixed(1)}K`;
  return `${sym}${num.toFixed(0)}`;
}

function fmtShort(n) {
  if (n >= 100000) return `${(n / 100000).toFixed(0)}L`;
  if (n >= 1000) return `${(n / 1000).toFixed(0)}K`;
  return `${Math.round(n)}`;
}

// Turn a backend daily_revenue date (ISO string or "YYYY-MM-DD") into a short axis label.
function fmtDayLabel(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr).slice(5); // fallback: "07-09"
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function buildAreaPath(data, w, h) {
  if (!data || data.length < 2) return { line: '', area: '' };
  const minV = Math.min(...data) * 0.9;
  const maxV = Math.max(...data) * 1.05;
  const range = maxV - minV || 1;
  const innerW = w - CHART_PADDING_L - CHART_PADDING_R;
  const innerH = h - CHART_PADDING_T - CHART_PADDING_B;

  const pts = data.map((v, i) => ({
    x: CHART_PADDING_L + (i / (data.length - 1)) * innerW,
    y: CHART_PADDING_T + innerH - ((v - minV) / range) * innerH,
  }));

  // Smooth cubic bezier
  let line = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length; i++) {
    const cp1x = pts[i - 1].x + (pts[i].x - pts[i - 1].x) / 3;
    const cp1y = pts[i - 1].y;
    const cp2x = pts[i].x - (pts[i].x - pts[i - 1].x) / 3;
    const cp2y = pts[i].y;
    line += ` C ${cp1x} ${cp1y} ${cp2x} ${cp2y} ${pts[i].x} ${pts[i].y}`;
  }

  const bottom = CHART_PADDING_T + innerH;
  const area =
    line +
    ` L ${pts[pts.length - 1].x} ${bottom} L ${pts[0].x} ${bottom} Z`;

  return { line, area, pts, minV, maxV };
}

// ─── Animated Pill Selector ───────────────────────────────────────────────────

function RangeSelector({ selected, onChange }) {
  const { colors } = useTheme();
  const rs = useMemo(() => makeRsStyles(colors), [colors]);
  const pillWidth = (SCREEN_W - 32 - 8) / RANGES.length; // card - gap
  const selectedIdx = RANGES.indexOf(selected);
  const slideX = useSharedValue(selectedIdx * pillWidth);

  useEffect(() => {
    slideX.value = withSpring(selectedIdx * pillWidth, {
      damping: 18,
      stiffness: 200,
    });
  }, [selectedIdx, pillWidth]);

  const indicatorStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: slideX.value }],
  }));

  return (
    <View style={rs.track}>
      <Animated.View style={[rs.indicator, { width: pillWidth }, indicatorStyle]} />
      {RANGES.map((r) => (
        <TouchableOpacity
          key={r}
          style={[rs.pill, { width: pillWidth }]}
          onPress={() => onChange(r)}
          activeOpacity={0.8}
        >
          <Text style={[rs.pillText, selected === r && rs.pillTextActive]}>
            {r}
          </Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

function makeRsStyles(colors) {
  return StyleSheet.create({
    track: {
      flexDirection: 'row',
      backgroundColor: colors.card,
      borderRadius: 12,
      padding: 4,
      position: 'relative',
      overflow: 'hidden',
      borderWidth: 1,
      borderColor: colors.border,
    },
    indicator: {
      position: 'absolute',
      top: 4,
      left: 4,
      height: 32,
      borderRadius: 9,
      backgroundColor: colors.pillBg,
      borderWidth: 1,
      borderColor: colors.border,
    },
    pill: {
      height: 32,
      justifyContent: 'center',
      alignItems: 'center',
      zIndex: 1,
    },
    pillText: { fontSize: 13, fontWeight: '600', color: colors.textMuted },
    pillTextActive: { color: colors.text, fontWeight: '700' },
  });
}

// ─── KPI Card ─────────────────────────────────────────────────────────────────

function KpiCard({ label, value, change, index }) {
  const { colors } = useTheme();
  const kpi = useMemo(() => makeKpiStyles(colors), [colors]);
  const opacity = useSharedValue(0);
  const translateY = useSharedValue(20);

  useEffect(() => {
    opacity.value = withDelay(index * 80, withTiming(1, { duration: 350 }));
    translateY.value = withDelay(
      index * 80,
      withSpring(0, { damping: 14, stiffness: 180 })
    );
  }, [value]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  const hasChange = change != null && Number.isFinite(Number(change));
  const up = hasChange && Number(change) >= 0;
  const changeColor = up ? colors.success : colors.error;

  return (
    <Animated.View style={[kpi.card, animStyle]}>
      <Text style={kpi.label} numberOfLines={1}>
        {label}
      </Text>
      <Text style={kpi.value} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      {hasChange && (
        <View style={kpi.trendRow}>
          <Ionicons
            name={up ? 'arrow-up' : 'arrow-down'}
            size={11}
            color={changeColor}
          />
          <Text style={[kpi.trendText, { color: changeColor }]}>
            {Math.abs(Number(change)).toFixed(1)}%
          </Text>
        </View>
      )}
    </Animated.View>
  );
}

function makeKpiStyles(colors) {
  return StyleSheet.create({
    card: {
      flex: 1,
      backgroundColor: colors.card,
      borderRadius: 14,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
    },
    label: { fontSize: 10, color: colors.textMuted, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 4 },
    value: { fontSize: 17, fontWeight: '800', color: colors.text, letterSpacing: -0.3 },
    trendRow: { flexDirection: 'row', alignItems: 'center', gap: 2, marginTop: 4 },
    trendText: { fontSize: 11, fontWeight: '700' },
  });
}

// ─── Revenue Area Chart ────────────────────────────────────────────────────────

function RevenueChart({ data, labels }) {
  const { colors } = useTheme();
  const { symbol } = useCurrency();
  const [tooltip, setTooltip] = useState(null);
  const drawProgress = useSharedValue(0);
  const [pathMeta, setPathMeta] = useState(null);
  const [totalLength, setTotalLength] = useState(1000);

  const w = CHART_W;
  const h = CHART_H;

  const meta = useMemo(() => buildAreaPath(data, w, h), [data, w, h]);

  useEffect(() => {
    setPathMeta(meta);
    // Reset and animate
    drawProgress.value = 0;
    drawProgress.value = withTiming(1, {
      duration: 1200,
      easing: Easing.out(Easing.cubic),
    });
    setTooltip(null);
  }, [data]);

  // Y-axis grid: 4 lines
  const innerH = h - CHART_PADDING_T - CHART_PADDING_B;
  const innerW = w - CHART_PADDING_L - CHART_PADDING_R;
  const minV = meta?.minV ?? 0;
  const maxV = meta?.maxV ?? 1;
  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
    y: CHART_PADDING_T + innerH - t * innerH,
    label: fmtShort(minV + t * (maxV - minV)),
  }));

  // X labels: show every nth
  const xStep = Math.max(1, Math.ceil((labels?.length ?? 1) / 6));
  const xLabels = (labels ?? []).map((l, i) => ({
    label: l,
    x: CHART_PADDING_L + (i / Math.max((labels?.length ?? 1) - 1, 1)) * innerW,
    show: i % xStep === 0 || i === (labels?.length ?? 1) - 1,
  }));

  // Handle touch on chart area
  const handleTouch = useCallback(
    (evt) => {
      if (!meta?.pts || meta.pts.length === 0) return;
      const touchX = evt.nativeEvent.locationX;
      // Find closest data point
      const idx = meta.pts.reduce((best, pt, i) => {
        return Math.abs(pt.x - touchX) < Math.abs(meta.pts[best].x - touchX)
          ? i
          : best;
      }, 0);
      const pt = meta.pts[idx];
      const val = data[idx];
      setTooltip({ x: pt.x, y: pt.y, val, idx, label: labels?.[idx] ?? '' });
    },
    [meta, data, labels]
  );

  return (
    <View>
      <Svg
        width={w}
        height={h}
        onPress={handleTouch}
        {...(Platform.OS !== 'web'
          ? {
              onResponderMove: (e) => handleTouch(e),
              onStartShouldSetResponder: () => true,
              onMoveShouldSetResponder: () => true,
            }
          : {})}
      >
        <Defs>
          <SvgLinearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0%" stopColor={colors.accent} stopOpacity="0.15" />
            <Stop offset="100%" stopColor={colors.accent} stopOpacity="0" />
          </SvgLinearGradient>
        </Defs>

        {/* Y-axis grid */}
        {gridLines.map((g, i) => (
          <G key={i}>
            <Line
              x1={CHART_PADDING_L}
              y1={g.y}
              x2={w - CHART_PADDING_R}
              y2={g.y}
              stroke={colors.border}
              strokeWidth="0.5"
              strokeDasharray="3 4"
            />
            <SvgText
              x={CHART_PADDING_L - 4}
              y={g.y + 4}
              textAnchor="end"
              fontSize="9"
              fill={colors.textMuted}
            >
              {g.label}
            </SvgText>
          </G>
        ))}

        {/* X-axis labels */}
        {xLabels.map((xl, i) =>
          xl.show ? (
            <SvgText
              key={i}
              x={xl.x}
              y={h - 4}
              textAnchor="middle"
              fontSize="9"
              fill={colors.textMuted}
            >
              {xl.label}
            </SvgText>
          ) : null
        )}

        {/* Area fill */}
        {meta?.area ? (
          <Path d={meta.area} fill="url(#areaGrad)" />
        ) : null}

        {/* Animated line stroke — we use a static path + clip trick */}
        {meta?.line ? (
          <Path
            d={meta.line}
            fill="none"
            stroke={colors.accent}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}

        {/* Tooltip */}
        {tooltip && (
          <G>
            <Line
              x1={tooltip.x}
              y1={CHART_PADDING_T}
              x2={tooltip.x}
              y2={CHART_PADDING_T + innerH}
              stroke={colors.accent}
              strokeWidth="1"
              strokeDasharray="3 3"
              opacity="0.6"
            />
            <Circle
              cx={tooltip.x}
              cy={tooltip.y}
              r="5"
              fill={colors.accent}
              stroke={colors.card}
              strokeWidth="2"
            />
            {/* Tooltip box */}
            <Rect
              x={Math.min(tooltip.x - 32, w - CHART_PADDING_R - 68)}
              y={tooltip.y - 42}
              width={68}
              height={28}
              rx="6"
              fill={colors.card}
              stroke={colors.border}
              strokeWidth="1"
            />
            <SvgText
              x={Math.min(tooltip.x - 32, w - CHART_PADDING_R - 68) + 34}
              y={tooltip.y - 32}
              textAnchor="middle"
              fontSize="9"
              fill={colors.textMuted}
            >
              {tooltip.label}
            </SvgText>
            <SvgText
              x={Math.min(tooltip.x - 32, w - CHART_PADDING_R - 68) + 34}
              y={tooltip.y - 20}
              textAnchor="middle"
              fontSize="11"
              fontWeight="700"
              fill={colors.accent}
            >
              {fmt(tooltip.val, symbol)}
            </SvgText>
          </G>
        )}
      </Svg>
    </View>
  );
}

// ─── Top Item Row (for FlashList) ─────────────────────────────────────────────

function TopItemRow({ item, index, maxRevenue }) {
  const { colors } = useTheme();
  const { symbol } = useCurrency();
  const ti = useMemo(() => makeTiStyles(colors), [colors]);
  const barProgress = useSharedValue(0);

  useEffect(() => {
    barProgress.value = 0;
    barProgress.value = withDelay(
      index * 60,
      withTiming(item.revenue / maxRevenue, { duration: 600, easing: Easing.out(Easing.cubic) })
    );
  }, [item.revenue, maxRevenue]);

  const barStyle = useAnimatedStyle(() => ({
    width: `${barProgress.value * 100}%`,
  }));

  const rankColors = [colors.text, colors.textSecondary, colors.textMuted];
  const rankColor = index < 3 ? rankColors[index] : colors.textMuted;

  return (
    <View style={ti.row}>
      <View style={ti.rankWrap}>
        <Text style={[ti.rank, { color: rankColor }]}>
          {index + 1}
        </Text>
      </View>
      <View style={ti.info}>
        <View style={ti.nameRow}>
          <Text style={ti.name} numberOfLines={1}>
            {item.name}
          </Text>
          <Text style={ti.revenue}>{fmt(item.revenue, symbol)}</Text>
        </View>
        <View style={ti.barTrack}>
          <Animated.View style={[ti.barFill, barStyle]} />
        </View>
        <Text style={ti.qty}>{item.qty} sold</Text>
      </View>
    </View>
  );
}

function makeTiStyles(colors) {
  return StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 10, paddingHorizontal: 16, gap: 10 },
    rankWrap: { width: 22, alignItems: 'center', paddingTop: 2 },
    rank: { fontSize: 13, fontWeight: '800' },
    info: { flex: 1 },
    nameRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 },
    name: { flex: 1, fontSize: 13, fontWeight: '600', color: colors.text, marginRight: 8 },
    revenue: { fontSize: 13, fontWeight: '700', color: colors.accent },
    barTrack: { height: 4, backgroundColor: colors.borderLight, borderRadius: 2, overflow: 'hidden' },
    barFill: { height: 4, backgroundColor: colors.accent, borderRadius: 2 },
    qty: { fontSize: 11, color: colors.textMuted, marginTop: 3 },
  });
}

// ─── Main Screen ──────────────────────────────────────────────────────────────

export default function ReportsScreen() {
  const { colors } = useTheme();
  const { symbol } = useCurrency();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  const [range, setRange] = useState('7D');
  const [refreshKey, setRefreshKey] = useState(0);
  const scrollRef = useRef(null);

  const apiRange = RANGE_MAP[range];
  const { data: apiData, isLoading, isError, error, refetch, isRefetching } = useReports(apiRange);

  // Use API data when present. When the report API returns empty we render a
  // clean empty state — we never fabricate revenue / orders / heatmap values.
  // Missing individual fields fall back to legitimate zeros / empty arrays.
  const data = useMemo(() => {
    const raw = apiData?.data ?? apiData;
    if (!raw || typeof raw !== 'object') return null;

    // Backend GET /reports/summary returns { total_revenue, total_orders,
    // avg_order_value, top_items:[{name,count,revenue}], daily_revenue:[{date,revenue,...}] }
    // (confirmed in backend/src/modules/reports/reports.routes.js /summary).
    // The chart reads revenue_series/revenue_labels → derive them from daily_revenue.
    const daily = Array.isArray(raw.daily_revenue) ? raw.daily_revenue : [];
    const revenue_series = daily.map((d) => Number(d.revenue ?? d.total ?? 0));
    const revenue_labels = daily.map((d) => fmtDayLabel(d.date));

    // top_items arrive as { name, count, revenue }; TopItemRow reads `qty`.
    const top_items = (Array.isArray(raw.top_items) ? raw.top_items : []).map((t, i) => ({
      id: t.menu_item_id ?? t.id ?? i,
      name: t.name ?? 'Unknown',
      revenue: Number(t.revenue ?? 0),
      qty: Number(t.count ?? t.quantity_sold ?? t.total_quantity ?? 0),
    }));

    const totalRevenue = Number(raw.total_revenue ?? 0);
    const totalOrders = Number(raw.total_orders ?? 0);

    // Best day = the highest-revenue day in the real trend.
    let best_day = '—';
    if (daily.length) {
      const top = daily.reduce((a, b) =>
        Number(b.revenue ?? 0) > Number(a.revenue ?? 0) ? b : a
      );
      best_day = fmtDayLabel(top.date);
    }

    const hasData =
      totalRevenue > 0 ||
      totalOrders > 0 ||
      revenue_series.some((v) => v > 0) ||
      top_items.length > 0;
    if (!hasData) return null;

    return {
      revenue_series,
      revenue_labels,
      total_revenue: totalRevenue,
      total_orders: totalOrders,
      avg_order_value: Number(raw.avg_order_value ?? 0),
      best_day,
      // /reports/summary carries no comparison window → no delta shown at all
      // (a green ↑0.0% would be fabricated growth).
      revenue_change: null,
      orders_change: null,
      avg_order_change: null,
      best_day_change: null,
      top_items,
    };
  }, [apiData]);

  const handleRefresh = useCallback(() => {
    setRefreshKey((k) => k + 1);
    refetch();
  }, [refetch]);

  const maxRevenue = useMemo(
    () => Math.max(...(data?.top_items ?? []).map((i) => i.revenue), 1),
    [data?.top_items]
  );


  const headerOpacity = useSharedValue(0);
  useEffect(() => {
    headerOpacity.value = withTiming(1, { duration: 500 });
  }, []);
  const headerStyle = useAnimatedStyle(() => ({ opacity: headerOpacity.value }));

  return (
    <View style={s.root}>
      {/* Header */}
      <View style={[s.header, { paddingTop: insets.top + 10 }]}>
        <Animated.View style={[s.headerContent, headerStyle]}>
          <View>
            <Text style={s.headerEye}>MS RM OWNER</Text>
            <Text style={s.headerTitle}>Analytics</Text>
          </View>
          <TouchableOpacity onPress={handleRefresh} style={s.refreshBtn}>
            <Ionicons name="refresh-outline" size={18} color={colors.textMuted} />
          </TouchableOpacity>
        </Animated.View>

        {/* Range Selector */}
        <View style={s.rangeWrap}>
          <RangeSelector selected={range} onChange={setRange} />
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={s.scroll}
        contentContainerStyle={[s.content, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={handleRefresh}
            tintColor={colors.accent}
            colors={[colors.accent]}
          />
        }
      >
        {isError ? (
          <View style={s.emptyWrap}>
            <Ionicons name="cloud-offline-outline" size={48} color={colors.textMuted} />
            <Text style={s.emptyTitle}>Could not load reports</Text>
            <Text style={s.emptySub}>{error?.response?.data?.message || error?.message || 'Check your connection and retry.'}</Text>
            <TouchableOpacity onPress={() => refetch()} style={{ marginTop: 14, backgroundColor: colors.accent, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 999 }}>
              <Text style={{ color: '#FFF', fontWeight: '700' }}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : data ? (
          <>
            {/* ── KPI Cards ─────────────────────────────────────── */}
            <Animated.View entering={Platform.OS !== 'web' ? FadeInDown.delay(100).duration(400) : undefined}>
              <View style={s.kpiRow}>
                <KpiCard
                  index={0}
                  label="Revenue"
                  value={fmt(data.total_revenue, symbol)}
                  change={data.revenue_change}
                />
                <KpiCard
                  index={1}
                  label="Orders"
                  value={String(data.total_orders ?? 0)}
                  change={data.orders_change}
                />
                <KpiCard
                  index={2}
                  label="Avg Order"
                  value={fmt(data.avg_order_value, symbol)}
                  change={data.avg_order_change}
                />
                <KpiCard
                  index={3}
                  label="Best Day"
                  value={data.best_day ?? '—'}
                  change={data.best_day_change}
                />
              </View>
            </Animated.View>

            {/* ── Revenue Chart ──────────────────────────────────── */}
            <Animated.View
              style={s.card}
              entering={Platform.OS !== 'web' ? FadeInDown.delay(150).duration(400) : undefined}
            >
              <SectionHeader
                title="Revenue"
                subtitle={`${range} trend`}
              />
              <RevenueChart
                key={`${range}-${refreshKey}`}
                data={data.revenue_series ?? []}
                labels={data.revenue_labels ?? []}
              />
              {(data.revenue_series?.length ?? 0) < 2 && (
                <Text style={{ color: colors.textMuted, fontSize: 12, marginTop: 6 }}>
                  Only one day in this range — pick 7D or longer to see a trend line.
                </Text>
              )}
            </Animated.View>

            {/* ── Top Items ──────────────────────────────────────── */}
            <Animated.View
              style={[s.card, s.cardNoPad]}
              entering={Platform.OS !== 'web' ? FadeInDown.delay(250).duration(400) : undefined}
            >
              <View style={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4 }}>
                <SectionHeader title="Top Dishes" subtitle={`ranked by revenue`} />
              </View>
              {(data.top_items ?? []).map((item, i) => (
                <View key={item.id ?? i}>
                  <TopItemRow item={item} index={i} maxRevenue={maxRevenue} />
                  {i < (data.top_items?.length ?? 0) - 1 && (
                    <View style={s.divider} />
                  )}
                </View>
              ))}
              {/* Spacer */}
              <View style={{ height: 8 }} />
            </Animated.View>

          </>
        ) : (
          /* ── Empty state — no fabricated numbers ─────────────── */
          <View style={s.emptyWrap}>
            <Ionicons name="bar-chart-outline" size={48} color={colors.textMuted} />
            <Text style={s.emptyTitle}>No data for this period</Text>
            <Text style={s.emptySub}>
              {isLoading
                ? 'Loading…'
                : 'Try a different range or check back once you have activity.'}
            </Text>
          </View>
        )}

        {/* ── Footer stamp ────────────────────────────────────── */}
        <Text style={s.stamp}>
          {isLoading
            ? 'Loading…'
            : data
            ? `Showing ${range} · pull to refresh`
            : ''}
        </Text>
      </ScrollView>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

function makeStyles(colors) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },

    header: {
      paddingHorizontal: 16,
      paddingBottom: 16,
      backgroundColor: colors.headerBg,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    headerContent: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'flex-end',
      marginBottom: 14,
    },
    headerEye: {
      fontSize: 10,
      fontWeight: '700',
      color: colors.textMuted,
      letterSpacing: 1.5,
      marginBottom: 2,
    },
    headerTitle: {
      fontSize: 26,
      fontWeight: '900',
      color: colors.text,
      letterSpacing: -0.5,
    },
    refreshBtn: {
      width: 36,
      height: 36,
      borderRadius: 10,
      backgroundColor: colors.bg,
      borderWidth: 1,
      borderColor: colors.border,
      justifyContent: 'center',
      alignItems: 'center',
    },
    rangeWrap: { marginTop: 4 },

    scroll: { flex: 1 },
    content: { padding: 16, gap: 14 },

    kpiRow: { flexDirection: 'row', gap: 8 },

    card: {
      backgroundColor: colors.card,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    cardNoPad: { padding: 0 },

    divider: {
      height: 1,
      backgroundColor: colors.borderLight,
      marginHorizontal: 16,
    },

    heatLegend: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginTop: 10,
    },
    heatLegendText: { fontSize: 10, color: colors.textMuted },
    heatGradBar: {
      flex: 1,
      height: 6,
      borderRadius: 3,
    },

    emptyWrap: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 80,
      gap: 10,
    },
    emptyTitle: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.text,
      letterSpacing: -0.2,
    },
    emptySub: {
      fontSize: 13,
      color: colors.textMuted,
      textAlign: 'center',
      paddingHorizontal: 32,
    },

    stamp: {
      fontSize: 11,
      color: colors.textMuted,
      textAlign: 'center',
      marginTop: 4,
      letterSpacing: 0.3,
    },
  });
}
