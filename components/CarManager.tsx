import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { Image } from "expo-image";
import { supabase } from "@/database/supabase";
import s from "@/styles/profilestyles";
import { colors } from "@/styles/themes";

type Car = {
  id: string;
  user_id: string;
  year: number | null;
  make: string;
  model: string;
  trim: string | null;
  color: string | null;
  description: string | null;
  photo_url: string | null;
  is_primary: boolean;
  is_sandbox: boolean;
};
type Form = {
  id: string | null;
  year: string;
  make: string;
  model: string;
  trim: string;
  color: string;
  description: string;
  photo_url: string | null;
  is_primary: boolean;
  is_sandbox: boolean;
};
type Identity = { userId: string | null; active: boolean; locked: boolean };
export type CarManagerProps = {
  userId: string | null;
  // Pass only account-scoped, verified useUserAccount values, never plan/status guesses.
  isPremium: boolean;
  accessScope: "production" | "sandbox" | "none";
  onUpgrade: () => void;
};

const columns = "id, user_id, year, make, model, trim, color, description, photo_url, is_primary, is_sandbox";
const emptyForm = (): Form => ({ id: null, year: "", make: "", model: "", trim: "", color: "", description: "", photo_url: null, is_primary: false, is_sandbox: false });
const toForm = (car: Car): Form => ({ ...car, year: car.year == null ? "" : String(car.year), trim: car.trim ?? "", color: car.color ?? "", description: car.description ?? "" });
const message = (error: unknown) => error && typeof error === "object" && "message" in error ? String(error.message) : "Please try again.";

export default function CarManager({ userId, isPremium, accessScope, onUpgrade }: CarManagerProps) {
  const [cars, setCars] = useState<Car[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [dataOwner, setDataOwner] = useState(userId);
  const identity = useRef<Identity>({ userId, active: true, locked: false });
  const formVersion = useRef(0);
  if (identity.current.userId !== userId) {
    identity.current.active = false;
    identity.current = { userId, active: true, locked: false };
  }
  const renderedIdentity = identity.current;
  const renderedFormVersion = formVersion.current;
  const current = (ticket: Identity) => identity.current === ticket && ticket.active;
  const sandbox = isPremium && accessScope === "sandbox";
  const production = isPremium && accessScope === "production";
  const addAllowed = production || (sandbox ? cars.length < 5 : !cars.some(car => !car.is_sandbox));

  function reset() {
    setDataOwner(userId);
    formVersion.current++;
    setForm(null);
    setCars([]);
    setLoaded(false);
    setLoading(Boolean(userId));
    setBusy(null);
    setError(null);
  }

  async function sessionFor(ticket: Identity) {
    const { data, error: authError } = await supabase.auth.getSession();
    if (!current(ticket) || authError || !ticket.userId || data.session?.user.id !== ticket.userId || !data.session.access_token) {
      throw new Error("Your account changed. Reopen My cars before trying again.");
    }
    return data.session.access_token;
  }

  useEffect(() => {
    let ticket = identity.current;
    ticket.active = true;
    reset();
    const { data: auth } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user.id !== userId) {
        ticket.active = false;
        reset();
      } else if (!ticket.active) {
        ticket = { userId, active: true, locked: false };
        identity.current = ticket;
        reset();
        setReload(value => value + 1);
      }
    });
    return () => {
      ticket.active = false;
      auth.subscription.unsubscribe();
    };
    // Identity changes intentionally reset every local field, not just the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  useEffect(() => {
    const ticket = identity.current;
    let cancelled = false;
    if (!userId || !ticket.active) { setLoading(false); return; }
    setLoading(true);
    void (async () => {
      try {
        const token = await sessionFor(ticket);
        const { data, error: loadError } = await supabase.from("cars").select(columns)
          .eq("user_id", ticket.userId!).order("is_primary", { ascending: false })
          .order("year", { ascending: false, nullsFirst: false })
          .setHeader("Authorization", `Bearer ${token}`);
        if (!current(ticket) || cancelled) return;
        if (loadError) throw loadError;
        setCars(((data ?? []) as Car[]).filter(car => car.user_id === ticket.userId));
        setLoaded(true);
      } catch (cause) {
        if (current(ticket) && !cancelled) { setError(message(cause)); setLoaded(false); }
      } finally {
        if (current(ticket) && !cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, reload]);

  function openForm(next: Form | null) {
    if (!current(renderedIdentity) || renderedIdentity.locked) return;
    formVersion.current++;
    setError(null);
    setForm(next);
  }

  async function pickPhoto() {
    const ticket = renderedIdentity;
    if (!form || !current(ticket) || ticket.locked || formVersion.current !== renderedFormVersion) return;
    ticket.locked = true;
    const version = formVersion.current;
    const valid = () => current(ticket) && formVersion.current === version;
    setBusy("photo");
    setError(null);
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!valid()) return;
      if (permission.status !== "granted") throw new Error("Allow photo library access to choose a car photo.");
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: "images", allowsEditing: true, aspect: [4, 3], quality: 0.9 });
      if (!valid() || result.canceled || !result.assets[0]) return;
      const asset = result.assets[0];
      const response = await fetch(asset.uri);
      const bytes = await response.arrayBuffer();
      const token = await sessionFor(ticket);
      if (!valid()) return;
      const ext = asset.mimeType === "image/png" ? "png" : asset.mimeType === "image/heic" ? "heic" : "jpg";
      const path = `${ticket.userId}/cars/${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.${ext}`;
      const { error: uploadError } = await supabase.storage.from("avatars").upload(path, bytes, {
        contentType: asset.mimeType || "image/jpeg", upsert: false,
        headers: { Authorization: `Bearer ${token}` },
      });
      if (uploadError) throw uploadError;
      if (!valid()) return;
      const { data } = supabase.storage.from("avatars").getPublicUrl(path);
      setForm(previous => previous ? { ...previous, photo_url: data.publicUrl } : null);
    } catch (cause) {
      if (valid()) setError(`Photo upload failed. ${message(cause)}`);
    } finally {
      ticket.locked = false;
      if (valid()) setBusy(null);
    }
  }

  async function saveCar() {
    const ticket = renderedIdentity;
    if (!form || !current(ticket) || ticket.locked || !loaded || formVersion.current !== renderedFormVersion) return;
    const draft = form;
    if (!draft.id && !addAllowed) { setError(sandbox ? "Sandbox garages are limited to 5 cars total." : "Your first car is free. Premium is required for additional cars."); return; }
    if (!/^\d{4}$/.test(draft.year.trim()) || Number(draft.year) < 1886 || Number(draft.year) > new Date().getFullYear() + 2 || !draft.make.trim() || !draft.model.trim()) {
      setError("Enter a valid four-digit year, make, and model.");
      return;
    }
    // Lock before the first auth await: two taps in the same render are one write.
    ticket.locked = true;
    setBusy("save");
    setError(null);
    let saved: Car | null = null;
    try {
      const token = await sessionFor(ticket);
      const payload = { year: Number(draft.year.trim()), make: draft.make.trim(), model: draft.model.trim(), trim: draft.trim.trim() || null,
        color: draft.color.trim() || null, description: draft.description.trim() || null, photo_url: draft.photo_url, is_primary: draft.is_primary };
      const query = draft.id
        ? supabase.from("cars").update(payload).eq("id", draft.id).eq("user_id", ticket.userId!)
        : supabase.from("cars").insert({ ...payload, user_id: ticket.userId! });
      const { data, error: writeError } = await query.select(columns).single<Car>().setHeader("Authorization", `Bearer ${token}`);
      if (!current(ticket)) return;
      if (writeError) throw writeError;
      if (!data || data.user_id !== ticket.userId || (draft.id && data.id !== draft.id)) throw new Error("No car was saved. Access may have changed; reload and try again.");
      saved = data;
      // Preserve the committed ID before any follow-up, so Retry can never insert again.
      setForm(toForm(saved));
      setCars(previous => [...previous.filter(car => car.id !== data.id), data]);
      if (saved.is_primary) {
        const others = cars.filter(car => car.id !== data.id && car.is_primary && car.is_sandbox === data.is_sandbox);
        if (others.length) {
          const followupToken = await sessionFor(ticket);
          const { data: changed, error: primaryError } = await supabase.from("cars").update({ is_primary: false })
            .eq("user_id", ticket.userId!).eq("is_sandbox", saved.is_sandbox)
            .in("id", others.map(car => car.id)).eq("is_primary", true).select("id")
            .setHeader("Authorization", `Bearer ${followupToken}`);
          if (!current(ticket)) return;
          if (primaryError) throw primaryError;
          if (!changed || others.some(car => !changed.some(row => row.id === car.id))) throw new Error("Not all previous primary cars could be updated.");
          setCars(previous => previous.map(car => others.some(other => other.id === car.id) ? { ...car, is_primary: false } : car));
        }
      }
      setForm(null);
      formVersion.current++;
    } catch (cause) {
      if (current(ticket)) setError(saved ? `Car saved, but the primary change was not completed. Retry Update car. ${message(cause)}` : message(cause));
    } finally {
      ticket.locked = false;
      if (current(ticket)) setBusy(null);
    }
  }

  function confirmDelete(car: Car) {
    const ticket = renderedIdentity;
    if (!current(ticket) || ticket.locked || car.user_id !== ticket.userId) return;
    Alert.alert("Delete car?", `Remove ${[car.year, car.make, car.model].filter(Boolean).join(" ")} from your garage? This cannot be undone.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete car", style: "destructive", onPress: () => {
        if (!current(ticket) || ticket.locked) return;
        ticket.locked = true;
        setBusy(`delete:${car.id}`);
        setError(null);
        void (async () => {
          try {
            const token = await sessionFor(ticket);
            const { data, error: deleteError } = await supabase.from("cars").delete().eq("id", car.id).eq("user_id", ticket.userId!)
              .select("id").setHeader("Authorization", `Bearer ${token}`);
            if (!current(ticket)) return;
            if (deleteError) throw deleteError;
            if (!data?.some(row => row.id === car.id)) throw new Error("No car was deleted. Access may have changed; reload and try again.");
            setCars(previous => previous.filter(row => row.id !== car.id));
            setForm(previous => previous?.id === car.id ? null : previous);
            formVersion.current++;
            // Legacy URLs can be shared. Car deletion never deletes Storage objects.
          } catch (cause) {
            if (current(ticket)) setError(message(cause));
          } finally {
            ticket.locked = false;
            if (current(ticket)) setBusy(null);
          }
        })();
      } },
    ]);
  }

  function action(label: string, onPress: () => void, primary = false, disabled = false, spinning = false) {
    return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: disabled || Boolean(busy), busy: spinning }}
      disabled={disabled || Boolean(busy)} onPress={onPress}
      style={[primary ? s.primaryBtn : s.secondaryBtn, s.carsManagerButton, !primary && s.carsManagerSecondary, (disabled || busy) && { opacity: 0.6 }]}>
      {spinning ? <ActivityIndicator color={colors.offwhite} /> : <Text style={[s.primaryBtnText, s.carsManagerButtonText]}>{label}</Text>}
    </Pressable>;
  }

  if (!userId || !identity.current.active) return <Text style={s.placeholderText}>Sign in to manage your cars.</Text>;
  if (dataOwner !== userId) return <ActivityIndicator color={colors.offwhite} />;
  return <View style={s.carsManagerStack}>
    <Text style={s.placeholderText}>Your first car is free. Premium unlocks additional cars.</Text>
    {sandbox ? <Text style={s.placeholderText}>Sandbox Premium additions are test cars, separate from production content. Limit: 5 cars total, including existing cars.</Text> : null}
    {error ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={s.error}>{error}</Text> : null}
    {loading ? <View style={s.carsLoadingWrap}><ActivityIndicator color={colors.offwhite} /><Text style={s.placeholderText}>Loading cars...</Text></View> : null}
    {!loading && !loaded ? action("Retry loading cars", () => { setError(null); setReload(value => value + 1); }) : null}
    {loaded && !form ? addAllowed ? action("Add car", () => openForm(emptyForm()), true) : <>
      <Text style={s.placeholderText}>{sandbox ? "Sandbox garage limit reached (5 cars total)." : "Premium is required to add another car."}</Text>
      {!sandbox ? action("View Premium", onUpgrade) : null}
    </> : null}
    {form ? <View style={[s.settingsSectionCard, s.carsManagerStack]}>
      <Text style={s.settingsRowTitle}>{form.id ? "Edit car" : "Add car"}</Text>
      {form.is_sandbox ? <Text style={s.carMeta}>Sandbox test car</Text> : null}
      {([['year', 'Year *'], ['make', 'Make *'], ['model', 'Model *'], ['trim', 'Trim'], ['color', 'Color'], ['description', 'Notes']] as const).map(([field, label]) => <View key={field} style={s.field}>
        <Text style={s.label}>{label}</Text>
        <TextInput accessibilityLabel={label} value={form[field]} editable={!busy} keyboardType={field === "year" ? "number-pad" : "default"}
          multiline={field === "description"} placeholderTextColor={colors.silver} style={[s.input, field === "description" && s.textarea]}
          onChangeText={value => {
            if (current(renderedIdentity) && formVersion.current === renderedFormVersion)
              setForm(previous => previous ? { ...previous, [field]: value } : null);
          }} />
      </View>)}
      {form.photo_url ? <Image accessibilityLabel="Car photo preview" source={{ uri: form.photo_url }} style={s.addCarPhotoPreview} cachePolicy="memory-disk" /> : null}
      {action(form.photo_url ? "Change photo" : "Choose photo", () => void pickPhoto(), false, false, busy === "photo")}
      <Pressable accessibilityRole="checkbox" accessibilityLabel="Primary car" accessibilityState={{ checked: form.is_primary, disabled: Boolean(busy) }} disabled={Boolean(busy)}
        onPress={() => {
          if (current(renderedIdentity) && formVersion.current === renderedFormVersion)
            setForm(previous => previous ? { ...previous, is_primary: !previous.is_primary } : null);
        }}
        style={[s.primaryToggle, s.carsManagerButton, form.is_primary && s.primaryToggleActive]}>
        <Text style={s.primaryToggleText}>{form.is_primary ? "Primary car: Yes" : "Set as primary car"}</Text>
      </Pressable>
      {action(form.id ? "Update car" : "Save car", () => void saveCar(), true, form.is_sandbox && !sandbox, busy === "save")}
      {action("Cancel", () => openForm(null))}
    </View> : null}
    {loaded && cars.length === 0 ? <Text style={s.placeholderText}>No cars added yet.</Text> : null}
    {cars.map(car => <View key={car.id} style={s.carCard}>
      {car.photo_url ? <Image accessibilityLabel={`${car.make} ${car.model} photo`} source={{ uri: car.photo_url }} style={[s.carImage, { borderRadius: 14 }]} cachePolicy="memory-disk" /> : null}
      <View style={s.carContent}>
        <Text style={s.carTitle}>{[car.year, car.make, car.model].filter(Boolean).join(" ")}</Text>
        {car.is_sandbox ? <Text style={s.carMeta}>Sandbox test car</Text> : null}
        <Text style={s.carMeta}>{[car.trim, car.color, car.is_primary ? "Primary" : null].filter(Boolean).join(" / ")}</Text>
        {car.description ? <Text style={s.carDescription}>{car.description}</Text> : null}
        {car.is_sandbox && !sandbox ? <Text style={s.placeholderText}>Active sandbox access is required to edit this test car. It cannot be converted to a production car.</Text> : null}
        <View style={s.carsManagerStack}>
          {action(`Edit ${car.make} ${car.model}`, () => openForm(toForm(car)), false, car.is_sandbox && !sandbox)}
          {action(`Delete ${car.make} ${car.model}`, () => confirmDelete(car), false, false, busy === `delete:${car.id}`)}
        </View>
      </View>
    </View>)}
  </View>;
}
