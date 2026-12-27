import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import { PRIVACY, TERMS } from "@/features/support/legalDocuments";
import { getSupportLinks } from "@/features/support/supportLinks";

export default function LegalScreen() {
  const router = useRouter();
  const { document, returnTo } = useLocalSearchParams<{
    document?: string | string[];
    returnTo?: string | string[];
  }>();
  const content = document === "terms" ? TERMS : PRIVACY;
  const destination = returnTo === "/edit-profile" ? "/edit-profile" : "/map";
  const links = getSupportLinks();
  const hostedUrl = document === "terms" ? links.termsUrl : links.privacyUrl;
  const [linkError, setLinkError] = useState<string | null>(null);
  async function openLink(url: string) {
    setLinkError(null);
    try { await Linking.openURL(url); }
    catch { setLinkError("Could not open the link. Check your connection and whether a browser or mail app is available."); }
  }

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>{content.title}</Text>
        <Text style={styles.updated}>Current in-app document</Text>
        {content.sections.map(([heading, body]) => (
          <View key={heading} style={styles.section}>
            <Text style={styles.heading}>{heading}</Text>
            <Text style={styles.body}>{body}</Text>
          </View>
        ))}
        {links.supportUrl ? (
          <Pressable accessibilityRole="link" onPress={() => void openLink(links.supportUrl!)} style={styles.link}>
            <Text style={styles.back}>Contact support</Text>
            <Text style={styles.body}>{links.supportUrl}</Text>
          </Pressable>
        ) : <Text style={styles.note}>Support contact is not configured in this build. No support address is available here. Account export and deletion remain available in Settings &gt; Account.</Text>}
        {hostedUrl ? <Pressable accessibilityRole="link" onPress={() => void openLink(hostedUrl)} style={styles.link}><Text style={styles.back}>Open hosted {document === "terms" ? "terms" : "privacy policy"}</Text></Pressable> : null}
        {document === "terms" ? <Pressable accessibilityRole="link" onPress={() => void openLink("https://www.apple.com/legal/internet-services/itunes/dev/stdeula/")} style={styles.link}><Text style={styles.back}>Apple Standard EULA</Text></Pressable> : null}
        {document === "terms" ? <Pressable accessibilityRole="link" onPress={() => void openLink("https://apps.apple.com/account/subscriptions")} style={styles.link}><Text style={styles.back}>Manage Apple subscriptions</Text></Pressable> : null}
        {linkError ? <Text style={styles.note}>{linkError}</Text> : null}
        <Text onPress={() => router.replace(destination)} style={styles.back}>Go back</Text>
      </ScrollView>
    </View>
  );
}

const styles = {
  screen: { flex: 1, backgroundColor: "#050505" },
  content: { padding: 20, paddingTop: 68, paddingBottom: 40 },
  title: { color: "#fff", fontSize: 27, fontWeight: "900" as const },
  updated: { color: "#888", marginTop: 6 },
  section: { marginTop: 24 },
  heading: { color: "#fff", fontSize: 17, fontWeight: "800" as const },
  body: { color: "#c4c4c4", lineHeight: 22, marginTop: 8 },
  note: { color: "#999", lineHeight: 20, marginTop: 28 },
  back: { color: "#ef4444", fontWeight: "800" as const, marginTop: 28 },
  link: { minHeight: 48, justifyContent: "center" as const },
};
