import { CameraView, useCameraPermissions } from "expo-camera";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import { AppState, Linking, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, styles } from "../theme";

/**
 * Full-screen camera that reads the pairing QR from desktop Settings → Mobile.
 * Calls `onCode` once with the raw text; the caller decides whether it's a Rig code.
 */
export function ScanScreen({
  onCode,
  onCancel,
}: {
  onCode: (text: string) => boolean;
  onCancel: () => void;
}) {
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [hint, setHint] = useState<string | null>(null);
  const done = useRef(false);

  // Back from the phone's settings (where the camera may have just been allowed): check again.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void getPermission().catch(() => {});
    });
    return () => sub.remove();
  }, [getPermission]);

  if (!permission) return <SafeAreaView style={styles.root} />;

  if (!permission.granted) {
    return (
      <SafeAreaView style={[styles.root, styles.pad]}>
        <StatusBar style="light" />
        <Text style={styles.title}>Scan to connect</Text>
        <Text style={styles.sub}>
          Rig needs the camera to read the QR code on your computer. Nothing is recorded.
        </Text>
        <Pressable
          style={styles.btn}
          onPress={() => {
            if (permission.canAskAgain) void requestPermission();
            else void Linking.openSettings();
          }}
        >
          <Text style={styles.btnText}>
            {permission.canAskAgain ? "Allow camera" : "Open phone settings"}
          </Text>
        </Pressable>
        <Pressable onPress={onCancel} style={{ marginTop: 16, alignSelf: "center" }}>
          <Text style={styles.link}>Cancel</Text>
        </Pressable>
      </SafeAreaView>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: "#000" }}>
      <StatusBar style="light" />
      <CameraView
        style={{ flex: 1 }}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
        onBarcodeScanned={({ data }) => {
          if (done.current) return;
          if (onCode(data)) done.current = true;
          else setHint("That isn't a Rig code. Open Settings → Mobile on your computer.");
        }}
      />
      {/* Frame and instructions over the camera. */}
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          inset: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: 240,
            height: 240,
            borderRadius: 24,
            borderWidth: 3,
            borderColor: "#0071e3",
          }}
        />
        <View
          style={{
            marginTop: 24,
            marginHorizontal: 24,
            paddingVertical: 12,
            paddingHorizontal: 16,
            borderRadius: 14,
            backgroundColor: "rgba(0,0,0,0.7)",
          }}
        >
          <Text
            style={{
              color: "#fff",
              fontSize: 15,
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            Point at the QR code in Rig on your computer
          </Text>
          <Text
            style={{
              color: hint ? colors.warn : "#d4d4d8",
              fontSize: 13,
              marginTop: 6,
              textAlign: "center",
            }}
          >
            {hint ?? "Settings → Mobile, with both on the same Wi‑Fi"}
          </Text>
        </View>
      </View>
      <SafeAreaView style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
        <Pressable
          onPress={onCancel}
          style={{
            margin: 16,
            alignSelf: "flex-start",
            paddingVertical: 8,
            paddingHorizontal: 14,
            borderRadius: 999,
            backgroundColor: "rgba(0,0,0,0.7)",
          }}
        >
          <Text style={[styles.link, { color: "#fff" }]}>✕ Cancel</Text>
        </Pressable>
      </SafeAreaView>
    </View>
  );
}
