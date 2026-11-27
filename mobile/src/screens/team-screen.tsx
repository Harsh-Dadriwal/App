import { Linking, StyleSheet, Text, View } from "react-native";
import { AppButton, QueryState, ScreenShell } from "@/components/ui";
import { useRows } from "@/components/app-state";
import { palette, radii, shadow } from "@/lib/theme";
import { listManagedSites } from "@/lib/backend/sites-gateway";
import { SITE_VERIFICATION_LABELS, type ManagedSite } from "@mahalaxmi/core/gateway/sites-gateway";

/** Customers: only the electricians and architects the shop assigned to their own sites. */
export function TeamScreen() {
  const sites = useRows<ManagedSite>(async () => {
    const result = await listManagedSites();
    return { data: result.data?.sites ?? [], error: result.error };
  }, []);

  return (
    <ScreenShell title="My team" subtitle="Your electrician and architect" currentScreen="team" showBack>
      <QueryState
        loading={sites.loading}
        error={sites.error}
        hasData={sites.data.length > 0}
        empty="Add your site on the website under Sites. Once the shop verifies it, your electrician and architect appear here."
      >
        {sites.data.map((site) => (
          <View key={site.id} style={styles.card}>
            <View style={styles.head}>
              <Text style={styles.site}>{site.site_name}</Text>
              <Text style={[styles.pill, site.verification_status === "verified" ? styles.ok : site.verification_status === "rejected" ? styles.bad : styles.wait]}>
                {SITE_VERIFICATION_LABELS[site.verification_status]}
              </Text>
            </View>
            {site.verification_status === "rejected" && site.verification_note ? <Text style={styles.muted}>Shop: {site.verification_note}</Text> : null}
            {site.team.length ? (
              site.team.map((member) => (
                <View key={member.assignment_id} style={styles.member}>
                  <Text style={styles.name}>{member.full_name}</Text>
                  <Text style={styles.muted}>
                    {member.role === "electrician" ? "Electrician" : "Architect"}
                    {member.city ? ` · ${member.city}` : ""}
                  </Text>
                  {member.phone ? (
                    <View style={styles.row}>
                      <View style={{ flex: 1 }}>
                        <AppButton label="Call" icon="phone" onPress={() => void Linking.openURL(`tel:${member.phone}`)} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <AppButton label="WhatsApp" icon="message-circle" kind="secondary" onPress={() => void Linking.openURL(`https://wa.me/${member.phone!.replace(/\D/g, "")}`)} />
                      </View>
                    </View>
                  ) : null}
                </View>
              ))
            ) : (
              <Text style={styles.muted}>
                {site.verification_status === "verified" ? "The shop will assign your electrician or architect soon." : "The shop checks every new site before assigning anyone to it."}
              </Text>
            )}
          </View>
        ))}
      </QueryState>
    </ScreenShell>
  );
}

const styles = StyleSheet.create({
  card: { gap: 10, padding: 16, borderRadius: radii.lg, backgroundColor: palette.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.line, ...shadow },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  site: { flex: 1, fontSize: 16, fontWeight: "900", color: palette.ink },
  pill: { overflow: "hidden", paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, fontSize: 12, fontWeight: "800" },
  ok: { color: palette.success, backgroundColor: palette.successSoft },
  bad: { color: palette.danger, backgroundColor: palette.dangerSoft },
  wait: { color: palette.brandDeep, backgroundColor: palette.brandSoft },
  member: { gap: 4, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.line },
  name: { fontSize: 15.5, fontWeight: "800", color: palette.ink },
  muted: { color: palette.muted, fontSize: 13, lineHeight: 18 },
  row: { flexDirection: "row", gap: 10, marginTop: 6 }
});
