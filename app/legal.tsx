import { useLocalSearchParams, useRouter } from "expo-router";
import { ScrollView, Text, View } from "react-native";

const TERMS = {
  title: "Terms of Service",
  sections: [
    ["Using Cruizr", "Use Cruizr lawfully and respectfully. You are responsible for activity performed through your account."],
    ["Location and meet safety", "Location sharing is optional, but location data may be visible according to your settings and friendship/access rules. Use good judgment when meeting people in person."],
    ["User content", "You retain responsibility for content, profile information, meet details, and media you submit. Do not submit illegal, abusive, misleading, or unsafe content."],
    ["Moderation", "Cruizr may remove content, restrict accounts, or suspend/ban accounts when safety or policy concerns arise. You may submit an appeal when an active moderation action applies to your account."],
  ],
};

const PRIVACY = {
  title: "Privacy Policy",
  sections: [
    ["Data we use", "Cruizr stores account, profile, car, meet, attendance, friendship, report, and notification data needed to provide the app."],
    ["Location data", "Foreground location powers your map position. Optional background tracking can publish updates while the app is closed. Friends may see your last known location according to your visibility settings."],
    ["Sharing", "We share data with other users only through product features and your privacy settings. Push notifications use Expo notification delivery and registered device tokens."],
    ["Your controls", "You can update visibility settings, export account data, request a password reset, or permanently delete your account from Account settings."],
  ],
};

export default function LegalScreen() {
  const router = useRouter();
  const { document, returnTo } = useLocalSearchParams<{
    document?: string;
    returnTo?: string;
  }>();
  const content = document === "terms" ? TERMS : PRIVACY;
  const destination = returnTo === "/edit-profile" ? "/edit-profile" : "/map";

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>{content.title}</Text>
        <Text style={styles.updated}>Current app policy summary</Text>
        {content.sections.map(([heading, body]) => (
          <View key={heading} style={styles.section}>
            <Text style={styles.heading}>{heading}</Text>
            <Text style={styles.body}>{body}</Text>
          </View>
        ))}
        <Text style={styles.note}>For questions or formal requests, contact the Cruizr support team.</Text>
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
};
