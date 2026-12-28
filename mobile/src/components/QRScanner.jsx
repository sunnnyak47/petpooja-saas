/**
 * QRScanner — Camera-based QR scanner for table identification (expo-camera).
 *
 * Accepts BOTH the legacy `petpooja://table/<outlet>/<table>` deep-link AND the
 * web ordering URL the app itself generates (`…/#/order?outlet=&table=`), via
 * the shared, unit-tested parseTableQr() helper.
 *
 * Props:
 *   onScan(tableId, outletId) — called when a valid MSRM table QR is scanned
 *   onClose() — called to dismiss the scanner
 *   visible — boolean controlling display
 */
import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
  Platform,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { parseTableQr } from '../lib/tableQr';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const SCAN_AREA_SIZE = 240;

export default function QRScanner({ onScan, onClose, visible }) {
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [flashOn, setFlashOn] = useState(false);

  const granted = !!permission?.granted;
  const denied = !!permission && !permission.granted && !permission.canAskAgain;

  useEffect(() => {
    if (!visible) {
      setScanned(false);
      return;
    }
    // Ask on open if we haven't been granted and can still prompt.
    if (permission && !permission.granted && permission.canAskAgain) {
      requestPermission();
    }
  }, [visible, permission, requestPermission]);

  const handleBarCodeScanned = useCallback(
    ({ data }) => {
      if (scanned) return;
      setScanned(true);

      const parsed = parseTableQr(data);
      if (parsed) {
        onScan(parsed.tableId, parsed.outletId);
        onClose();
      } else {
        Alert.alert(
          'Invalid QR Code',
          'This QR code is not an MSRM table code. Please scan a table QR code.',
          [{ text: 'Try Again', onPress: () => setScanned(false) }]
        );
      }
    },
    [scanned, onScan, onClose]
  );

  if (!visible) return null;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={s.container}>
        {/* Header */}
        <View style={[s.header, { paddingTop: insets.top + 12 }]}>
          <TouchableOpacity onPress={onClose} style={s.closeBtn}>
            <Ionicons name="close" size={24} color="#fff" />
          </TouchableOpacity>
          <Text style={s.title}>Scan Table QR</Text>
          {granted && (
            <TouchableOpacity onPress={() => setFlashOn(v => !v)} style={s.flashBtn}>
              <Ionicons name={flashOn ? 'flash' : 'flash-outline'} size={22} color="#fff" />
            </TouchableOpacity>
          )}
        </View>

        {/* Camera or fallback */}
        {denied ? (
          <View style={s.fallback}>
            <Ionicons name="camera-outline" size={64} color="#94a3b8" />
            <Text style={s.fallbackTitle}>Camera Permission Denied</Text>
            <Text style={s.fallbackSub}>Please allow camera access in your device settings to scan QR codes.</Text>
            <TouchableOpacity onPress={onClose} style={s.fallbackBtn}>
              <Text style={s.fallbackBtnText}>Close</Text>
            </TouchableOpacity>
          </View>
        ) : granted ? (
          <View style={s.cameraWrap}>
            <CameraView
              onBarcodeScanned={scanned ? undefined : handleBarCodeScanned}
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              enableTorch={flashOn}
              facing="back"
              style={StyleSheet.absoluteFillObject}
            />

            {/* Viewfinder overlay */}
            <View style={s.overlay}>
              <View style={s.overlayTop} />
              <View style={s.overlayMiddle}>
                <View style={s.overlaySide} />
                <View style={s.scanArea}>
                  {/* Corner markers */}
                  <View style={[s.corner, s.cornerTL]} />
                  <View style={[s.corner, s.cornerTR]} />
                  <View style={[s.corner, s.cornerBL]} />
                  <View style={[s.corner, s.cornerBR]} />
                </View>
                <View style={s.overlaySide} />
              </View>
              <View style={s.overlayBottom}>
                <Text style={s.hint}>
                  {scanned ? 'Processing...' : 'Point camera at table QR code'}
                </Text>
                {scanned && (
                  <TouchableOpacity onPress={() => setScanned(false)} style={s.rescanBtn}>
                    <Text style={s.rescanText}>Tap to scan again</Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>
          </View>
        ) : (
          <View style={s.fallback}>
            <Ionicons name="hourglass-outline" size={48} color="#94a3b8" />
            <Text style={s.fallbackSub}>Requesting camera permission...</Text>
          </View>
        )}
      </View>
    </Modal>
  );
}

const OVERLAY_COLOR = 'rgba(0,0,0,0.6)';
const CORNER_SIZE = 22;
const CORNER_THICKNESS = 3;
const CORNER_COLOR = '#2563eb';

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingBottom: 16,
    backgroundColor: 'rgba(0,0,0,0.7)',
    zIndex: 10,
  },
  title: { color: '#fff', fontSize: 18, fontWeight: '700', flex: 1, textAlign: 'center' },
  closeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  flashBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },

  cameraWrap: { flex: 1 },
  overlay: { ...StyleSheet.absoluteFillObject, flexDirection: 'column' },
  overlayTop: { flex: 1, backgroundColor: OVERLAY_COLOR },
  overlayMiddle: { flexDirection: 'row', height: SCAN_AREA_SIZE },
  overlaySide: { flex: 1, backgroundColor: OVERLAY_COLOR },
  scanArea: { width: SCAN_AREA_SIZE, height: SCAN_AREA_SIZE },
  overlayBottom: {
    flex: 1,
    backgroundColor: OVERLAY_COLOR,
    alignItems: 'center',
    paddingTop: 24,
  },
  hint: { color: '#fff', fontSize: 14, textAlign: 'center' },
  rescanBtn: { marginTop: 12, paddingHorizontal: 24, paddingVertical: 12, minHeight: 44, justifyContent: 'center', backgroundColor: '#2563eb', borderRadius: 8 },
  rescanText: { color: '#fff', fontWeight: '600', fontSize: 14 },

  // Corner markers
  corner: {
    position: 'absolute',
    width: CORNER_SIZE,
    height: CORNER_SIZE,
    borderColor: CORNER_COLOR,
  },
  cornerTL: { top: 0, left: 0, borderTopWidth: CORNER_THICKNESS, borderLeftWidth: CORNER_THICKNESS },
  cornerTR: { top: 0, right: 0, borderTopWidth: CORNER_THICKNESS, borderRightWidth: CORNER_THICKNESS },
  cornerBL: { bottom: 0, left: 0, borderBottomWidth: CORNER_THICKNESS, borderLeftWidth: CORNER_THICKNESS },
  cornerBR: { bottom: 0, right: 0, borderBottomWidth: CORNER_THICKNESS, borderRightWidth: CORNER_THICKNESS },

  fallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 40,
    gap: 16,
  },
  fallbackTitle: { color: '#fff', fontSize: 20, fontWeight: '700', textAlign: 'center' },
  fallbackSub: { color: '#94a3b8', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  fallbackBtn: {
    marginTop: 8,
    paddingHorizontal: 32,
    paddingVertical: 12,
    backgroundColor: '#2563eb',
    borderRadius: 10,
  },
  fallbackBtnText: { color: '#fff', fontWeight: '600', fontSize: 16 },
});
