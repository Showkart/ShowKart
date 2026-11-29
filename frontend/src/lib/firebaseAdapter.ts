import {
  EmailAuthProvider,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile,
  type User as FirebaseUser,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import artistsSeed from "../../../backend/data/artists.json";
import concertsSeed from "../../../backend/data/concerts.json";
import metaSeed from "../../../backend/data/meta.json";
import media from "../../public/demo-media/map.json";
import { ApiError } from "./api";
import { assetUrl } from "./assets";
import { auth, db } from "./firebase";
import type {
  AppNotification,
  Artist,
  Booking,
  Concert,
  ConcertCategory,
  ConcertReview,
  DemoCard,
  User,
  WishlistItem,
} from "./types";

type UserDoc = User & {
  wishlist?: WishlistItem[];
  enquiries_viewed_at?: string;
};

type ConcertDoc = Concert & {
  occupied_seats?: string[];
};

type ReviewDoc = ConcertReview & {
  concert_id: string;
  concert_title?: string;
  user_id: string;
  updated_at?: string;
};

type CouponDoc = {
  code: string;
  type: string;
  value: number;
  min_amount: number;
  cap?: number;
  label?: string;
};

const CONCERT_DURATION_MS = 3 * 60 * 60 * 1000;
const stamp = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const image = (url: string) => assetUrl((media as Record<string, string>)[url] || url);

function fail(message: string, status = 400): never {
  throw new ApiError(status, { detail: message });
}

function mapFirebaseError(error: unknown, fallback: string): never {
  if (error instanceof ApiError) throw error;
  const code =
    error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
  switch (code) {
    case "auth/email-already-in-use":
      fail("Email already registered", 409);
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      fail("Invalid email or password", 401);
    case "auth/weak-password":
      fail("Use a stronger password (at least 8 characters)", 400);
    case "auth/too-many-requests":
      fail("Too many attempts. Please try again shortly.", 429);
    case "permission-denied":
      fail("You do not have permission to perform this action", 403);
    default:
      fail(error instanceof Error ? error.message : fallback, 400);
  }
}

let authReadyPromise: Promise<FirebaseUser | null> | null = null;
function waitForAuth(): Promise<FirebaseUser | null> {
  if (auth.currentUser) return Promise.resolve(auth.currentUser);
  if (!authReadyPromise) {
    authReadyPromise = new Promise((resolve) => {
      const unsubscribe = onAuthStateChanged(auth, (user) => {
        unsubscribe();
        resolve(user);
      });
    });
  }
  return authReadyPromise;
}

const concertHasEnded = (concert: { date: string; end_date?: string }) =>
  +new Date(concert.end_date || +new Date(concert.date) + CONCERT_DURATION_MS) <= Date.now();

function buildSeats(c: { categories: ConcertCategory[] }) {
  return c.categories.flatMap((cat) =>
    cat.rows
      .flatMap((row) =>
        Array.from({ length: cat.seats_per_row }, (_, i) => ({
          seat_id: `${row}${i + 1}`,
          row,
          category_key: cat.key,
          category_name: cat.name,
          price: cat.price,
        })),
      )
      .slice(0, cat.quantity),
  );
}

function computeTotals(b: Booking) {
  b.fee = Math.round(b.subtotal * 0.03);
  b.tax = Math.round((b.subtotal - b.discount + b.fee) * 0.18);
  b.total = b.subtotal - b.discount + b.fee + b.tax;
}

function formatCurrency(value: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(value);
}

function hydrateConcert(
  raw: ConcertDoc,
  artistsMap: Map<string, Artist>,
  reviews: ReviewDoc[],
): Concert {
  const layout = buildSeats(raw);
  const occupied = new Set(raw.occupied_seats || []);
  const endDate =
    raw.end_date || new Date(+new Date(raw.date) + CONCERT_DURATION_MS).toISOString();
  const concertReviews = reviews.filter((r) => r.concert_id === raw.id);
  const availableCount =
    typeof raw.available_count === "number"
      ? Math.max(0, raw.available_count)
      : Math.max(0, layout.length - occupied.size);

  return {
    ...raw,
    end_date: endDate,
    poster_url: image(raw.poster_url),
    artist_name: artistsMap.get(raw.artist_id)?.name || raw.artist_name,
    total_seats: layout.length,
    available_count: availableCount,
    booked: raw.booked ?? 0,
    min_price: Math.min(...raw.categories.map((x) => x.price)),
    is_past: +new Date(raw.date) <= Date.now(),
    is_ongoing: +new Date(raw.date) <= Date.now() && +new Date(endDate) > Date.now(),
    is_ended: +new Date(endDate) <= Date.now(),
    rating_avg: concertReviews.length
      ? concertReviews.reduce((sum, r) => sum + r.rating, 0) / concertReviews.length
      : null,
    reviews: concertReviews.map(({ id, user_name, rating, comment, created_at }) => ({
      id,
      user_name,
      rating,
      comment,
      created_at,
    })),
  };
}

function hydrateArtist(raw: Artist, concerts: Concert[]): Artist {
  const artistConcerts = concerts.filter((c) => c.artist_id === raw.id);
  return {
    ...raw,
    image_url: image(raw.image_url),
    concerts: artistConcerts,
    concert_count: artistConcerts.filter((c) => !c.is_past).length,
  };
}

let seedAttempted: Promise<void> | null = null;
export async function ensureSeeded(force = false): Promise<void> {
  if (seedAttempted && !force) return seedAttempted;
  seedAttempted = (async () => {
    try {
      const existing = await getDocs(query(collection(db, "concerts"), limit(1)));
      if (!existing.empty) return;

      const batch = writeBatch(db);
      for (const artist of artistsSeed) {
        batch.set(doc(db, "artists", artist.id), artist);
      }
      concertsSeed.forEach((c, i) => {
        const date = new Date(Date.now() + (7 + i * 3) * 86400000).toISOString();
        const totalSeats = buildSeats(c as unknown as Concert).length;
        batch.set(doc(db, "concerts", c.id), {
          ...c,
          date,
          end_date: new Date(+new Date(date) + CONCERT_DURATION_MS).toISOString(),
          total_seats: totalSeats,
          available_count: totalSeats,
          booked: 0,
          occupied_seats: [],
          min_price: Math.min(...c.categories.map((x) => x.price)),
          is_sample: true,
        });
      });
      for (const coupon of metaSeed.coupons) {
        batch.set(doc(db, "coupons", coupon.code), coupon);
      }
      await batch.commit();
    } catch {
      // Unauthenticated visitors may not have write permission under strict Firestore rules;
      // seeding will succeed as soon as an admin loads or triggers it.
    }
  })();
  return seedAttempted;
}

async function getCurrentUserDoc(): Promise<UserDoc | null> {
  const fbUser = await waitForAuth();
  if (!fbUser) return null;
  const userRef = doc(db, "users", fbUser.uid);
  const snap = await getDoc(userRef);
  if (snap.exists()) {
    const data = snap.data() as UserDoc;
    return { ...data, id: fbUser.uid };
  }
  const fallback: UserDoc = {
    id: fbUser.uid,
    full_name: fbUser.displayName || fbUser.email?.split("@")[0] || "ShowKart User",
    email: fbUser.email || "",
    mobile: "9999999999",
    role: "customer",
    created_at: stamp(),
    wishlist: [],
  };
  await setDoc(userRef, fallback);
  return fallback;
}

async function requireUser(admin = false): Promise<UserDoc> {
  const user = await getCurrentUserDoc();
  if (!user) fail("Please log in", 401);
  if (admin && user.role !== "admin") fail("Administrator access required", 403);
  return user;
}

async function requireCardManager(): Promise<UserDoc> {
  const user = await requireUser();
  if (user.role !== "card_manager") fail("Card Studio account required", 403);
  return user;
}

async function addNotification(userId: string, ref: string, title: string) {
  const id = uid();
  await setDoc(doc(db, "notifications", id), {
    id,
    user_id: userId,
    type: "booking",
    title,
    message: `${ref}: ${title}`,
    read: false,
    created_at: stamp(),
  } satisfies AppNotification & { user_id: string });
}

async function applyCouponCode(code: string, subtotal: number) {
  const normalized = code.trim().toUpperCase();
  const snap = await getDoc(doc(db, "coupons", normalized));
  const c = snap.exists()
    ? (snap.data() as CouponDoc)
    : (metaSeed.coupons.find((item) => item.code === normalized) as CouponDoc | undefined);
  if (!c || !Number.isFinite(subtotal) || subtotal < c.min_amount) {
    fail("Invalid coupon or minimum ticket amount not met");
  }
  const discount = Math.min(
    subtotal,
    c.cap || subtotal,
    c.type === "percent" ? Math.round((subtotal * c.value) / 100) : c.value,
  );
  return { valid: true, code: c.code, discount, message: `Coupon applied: save INR ${discount}` };
}

async function cancelBookingTransaction(bookingId: string, actor: UserDoc): Promise<Booking> {
  const cancelled = await runTransaction(db, async (tx) => {
    const bookingRef = doc(db, "bookings", bookingId);
    const bookingSnap = await tx.get(bookingRef);
    if (!bookingSnap.exists()) fail("Booking not found", 404);
    const b = bookingSnap.data() as Booking;
    if (b.user_id !== actor.id && actor.role !== "admin") fail("Booking not found", 404);
    if (!["pending", "confirmed"].includes(b.status)) {
      fail("This booking cannot be cancelled", 409);
    }

    const concertRef = doc(db, "concerts", b.concert_id);
    const concertSnap = await tx.get(concertRef);
    const seatIds = new Set(b.seats.map((s) => s.seat_id));

    if (concertSnap.exists()) {
      const c = concertSnap.data() as ConcertDoc;
      const layoutCount = buildSeats(c).length;
      const nextOccupied = (c.occupied_seats || []).filter((id) => !seatIds.has(id));
      const nextBooked =
        b.status === "confirmed" ? Math.max(0, (c.booked || 0) - b.seats.length) : c.booked || 0;
      tx.update(concertRef, {
        occupied_seats: nextOccupied,
        available_count: Math.max(0, layoutCount - nextOccupied.length),
        booked: nextBooked,
      });
    }

    let refunded = b.payment_refunded ?? false;
    if (b.status === "confirmed" && b.payment_card_id && !refunded) {
      const cardRef = doc(db, "demo_cards", b.payment_card_id);
      const cardSnap = await tx.get(cardRef);
      if (cardSnap.exists()) {
        const card = cardSnap.data() as DemoCard;
        tx.update(cardRef, {
          amount_spent: Math.max(0, card.amount_spent - b.total),
          available_balance: Math.min(card.spending_limit, card.available_balance + b.total),
        });
        refunded = true;
      }
    }

    const updated: Booking = {
      ...b,
      status: "cancelled",
      hold_expires_at: null,
      tickets: [],
      payment_refunded: refunded,
      refund_status: b.status === "confirmed" ? "Simulated refund completed" : null,
    };
    tx.update(bookingRef, {
      status: updated.status,
      hold_expires_at: updated.hold_expires_at,
      tickets: updated.tickets,
      payment_refunded: updated.payment_refunded,
      refund_status: updated.refund_status,
    });
    return updated;
  });

  await addNotification(cancelled.user_id, cancelled.ref, "Booking cancelled");
  return cancelled;
}

async function expireStaleBookingIfNeeded(b: Booking): Promise<Booking> {
  if (
    b.status !== "pending" ||
    (+new Date(b.hold_expires_at || 0) > Date.now() && +new Date(b.date) > Date.now())
  ) {
    return b;
  }
  return runTransaction(db, async (tx) => {
    const bookingRef = doc(db, "bookings", b.id);
    const bookingSnap = await tx.get(bookingRef);
    if (!bookingSnap.exists()) return b;
    const current = bookingSnap.data() as Booking;
    if (current.status !== "pending") return current;

    const concertRef = doc(db, "concerts", current.concert_id);
    const concertSnap = await tx.get(concertRef);
    if (concertSnap.exists()) {
      const c = concertSnap.data() as ConcertDoc;
      const seatIds = new Set(current.seats.map((s) => s.seat_id));
      const layoutCount = buildSeats(c).length;
      const nextOccupied = (c.occupied_seats || []).filter((id) => !seatIds.has(id));
      tx.update(concertRef, {
        occupied_seats: nextOccupied,
        available_count: Math.max(0, layoutCount - nextOccupied.length),
      });
    }
    tx.update(bookingRef, { status: "failed", hold_expires_at: null });
    return { ...current, status: "failed", hold_expires_at: null };
  });
}

async function fetchCatalog() {
  await ensureSeeded();
  const [concertsSnap, artistsSnap, reviewsSnap] = await Promise.all([
    getDocs(collection(db, "concerts")),
    getDocs(collection(db, "artists")),
    getDocs(collection(db, "reviews")),
  ]);
  const rawArtists = artistsSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as Artist);
  const artistsMap = new Map(rawArtists.map((a) => [a.id, a]));
  const reviews = reviewsSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as ReviewDoc);
  const rawConcerts = concertsSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as ConcertDoc);
  const concerts = rawConcerts.map((c) => hydrateConcert(c, artistsMap, reviews));
  return { rawArtists, rawConcerts, artistsMap, reviews, concerts };
}

export async function firebaseRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const url = new URL(path, "https://firebase.local");
  const p = url.pathname.split("/").filter(Boolean);
  const q = url.searchParams;
  const b = (body || {}) as Record<string, unknown>;

  if (p[0] === "auth") {
    if (p[1] === "me") {
      const user = await getCurrentUserDoc();
      return user as T;
    }
    if (p[1] === "logout") {
      await signOut(auth);
      authReadyPromise = null;
      return { message: "Signed out" } as T;
    }
    if (p[1] === "login") {
      try {
        const email = String(b.email || "")
          .trim()
          .toLowerCase();
        const password = String(b.password || "");
        await signInWithEmailAndPassword(auth, email, password);
        authReadyPromise = null;
        const user = await getCurrentUserDoc();
        if (!user) fail("Account profile not found", 404);
        if (user.role === "admin") {
          await ensureSeeded(true);
        }
        return user as T;
      } catch (error) {
        mapFirebaseError(error, "Login failed");
      }
    }
    if (p[1] === "register") {
      const email = String(b.email || "")
        .trim()
        .toLowerCase();
      const name = String(b.full_name || "").trim();
      const mobile = String(b.mobile || "");
      const password = String(b.password || "");
      const confirm = String(b.confirm_password || "");
      if (
        name.length < 2 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !/^\d{10}$/.test(mobile) ||
        password.length < 8 ||
        password !== confirm
      ) {
        fail("Check your name, email, 10-digit mobile number and matching passwords");
      }
      try {
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        await updateProfile(cred.user, { displayName: name });
        const userDoc: UserDoc = {
          id: cred.user.uid,
          full_name: name,
          email,
          mobile,
          role: "customer",
          created_at: stamp(),
          wishlist: [],
        };
        await setDoc(doc(db, "users", cred.user.uid), userDoc);
        authReadyPromise = null;
        return userDoc as T;
      } catch (error) {
        mapFirebaseError(error, "Registration failed");
      }
    }
    if (p[1] === "forgot-password") {
      const email = String(b.email || "")
        .trim()
        .toLowerCase();
      try {
        await sendPasswordResetEmail(auth, email);
        return {
          message: "Password reset email sent. Check your inbox.",
          simulated_code: null,
        } as T;
      } catch (error) {
        mapFirebaseError(error, "Could not send password reset email");
      }
    }
    if (p[1] === "reset-password") {
      fail("Use the password reset link sent to your email address.", 400);
    }

    const user = await requireUser();
    if (p[1] === "profile") {
      const name = String(b.full_name || "").trim();
      const mobile = String(b.mobile || "");
      if (name.length < 2) fail("Enter your full name");
      if (!/^\d{10}$/.test(mobile)) fail("Enter a valid 10-digit mobile number");
      await updateDoc(doc(db, "users", user.id), { full_name: name, mobile });
      if (auth.currentUser) {
        await updateProfile(auth.currentUser, { displayName: name });
      }
      return { ...user, full_name: name, mobile } as T;
    }
    if (p[1] === "change-password") {
      const fbUser = auth.currentUser;
      if (!fbUser || !fbUser.email) fail("Please log in again", 401);
      const currentPassword = String(b.current_password || "");
      const newPassword = String(b.new_password || "");
      if (
        newPassword.length < 8 ||
        (b.confirm_password !== undefined && newPassword !== String(b.confirm_password))
      ) {
        fail("Check your new passwords");
      }
      try {
        const credential = EmailAuthProvider.credential(fbUser.email, currentPassword);
        await reauthenticateWithCredential(fbUser, credential);
        await updatePassword(fbUser, newPassword);
        return { message: "Password changed" } as T;
      } catch (error) {
        mapFirebaseError(error, "Current password is incorrect");
      }
    }
  }

  if (p[0] === "feedback" && p[1] === "pending") {
    const u = await requireUser();
    if (u.role !== "customer") return [] as T;
    const [{ concerts }, bookingsSnap, reviewsSnap] = await Promise.all([
      fetchCatalog(),
      getDocs(query(collection(db, "bookings"), where("user_id", "==", u.id))),
      getDocs(query(collection(db, "reviews"), where("user_id", "==", u.id))),
    ]);
    const reviewed = new Set(reviewsSnap.docs.map((d) => (d.data() as ReviewDoc).concert_id));
    const concertMap = new Map(concerts.map((c) => [c.id, c]));
    const eligible = new Map<string, Record<string, unknown>>();
    for (const d of bookingsSnap.docs) {
      const booking = d.data() as Booking;
      if (booking.status !== "confirmed" || reviewed.has(booking.concert_id)) continue;
      const item = concertMap.get(booking.concert_id);
      if (!item || !concertHasEnded(item)) continue;
      if (!eligible.has(item.id)) {
        eligible.set(item.id, {
          concert_id: item.id,
          title: item.title,
          artist_name: item.artist_name,
          poster_url: item.poster_url,
          venue_name: item.venue_name,
          city: item.city,
          date: item.date,
          booking_ref: booking.ref,
        });
      }
    }
    return [...eligible.values()].sort(
      (a, c) => +new Date(String(c.date)) - +new Date(String(a.date)),
    ) as T;
  }

  if (p[0] === "cards") {
    const user = await requireCardManager();
    if (method === "GET" && !p[1]) {
      const snap = await getDocs(
        query(collection(db, "demo_cards"), where("user_id", "==", user.id)),
      );
      return snap.docs
        .map((d) => ({ ...d.data(), id: d.id }) as DemoCard)
        .sort((a, c) => +new Date(c.created_at) - +new Date(a.created_at)) as T;
    }
    if (method === "POST" && p[1] === "generate") {
      const banks: DemoCard["bank"][] = [
        "HDFC Bank",
        "ICICI Bank",
        "State Bank of India",
        "Axis Bank",
      ];
      const bank = b.bank as DemoCard["bank"];
      const cardType = b.card_type as DemoCard["card_type"];
      if (!banks.includes(bank)) fail("Choose a supported bank");
      if (!["credit", "debit"].includes(cardType)) fail("Choose a card type");
      const firstName = String(b.first_name || "")
        .trim()
        .replace(/\s+/g, " ");
      const lastName = String(b.last_name || "")
        .trim()
        .replace(/\s+/g, " ");
      if (firstName.length < 1 || lastName.length < 1) fail("Enter first and last name");

      const snap = await getDocs(
        query(collection(db, "demo_cards"), where("user_id", "==", user.id)),
      );
      const activeCards = snap.docs
        .map((d) => d.data() as DemoCard)
        .filter((card) => card.active);
      if (activeCards.length >= 20) fail("You can keep up to 20 active demo cards", 409);
      if (
        activeCards.some(
          (card) =>
            card.bank === bank &&
            card.first_name.trim().replace(/\s+/g, " ").toLocaleLowerCase() ===
              firstName.toLocaleLowerCase() &&
            card.last_name.trim().replace(/\s+/g, " ").toLocaleLowerCase() ===
              lastName.toLocaleLowerCase(),
        )
      ) {
        fail(`An active ${bank} card already exists for ${firstName} ${lastName}`, 409);
      }
      const randomDigits = (length: number) =>
        Array.from(crypto.getRandomValues(new Uint8Array(length)), (v) => String(v % 10)).join("");
      const prefix = {
        "HDFC Bank": "9901",
        "ICICI Bank": "9902",
        "State Bank of India": "9903",
        "Axis Bank": "9904",
      }[bank];
      const expiryYear =
        (new Date().getFullYear() + 2 + (crypto.getRandomValues(new Uint8Array(1))[0] % 4)) % 100;
      const card: DemoCard = {
        id: uid(),
        user_id: user.id,
        bank,
        card_type: cardType,
        first_name: firstName,
        last_name: lastName,
        holder_name: `${firstName} ${lastName}`,
        number: `${prefix}${randomDigits(12)}`,
        cvv: randomDigits(3),
        expiry: `${String(1 + (crypto.getRandomValues(new Uint8Array(1))[0] % 12)).padStart(2, "0")}/${String(expiryYear).padStart(2, "0")}`,
        pin: randomDigits(4),
        spending_limit: 100000,
        amount_spent: 0,
        available_balance: 100000,
        active: true,
        created_at: stamp(),
      };
      await setDoc(doc(db, "demo_cards", card.id), card);
      return card as T;
    }
    if (method === "DELETE" && p[1]) {
      const ref = doc(db, "demo_cards", p[1]);
      const snap = await getDoc(ref);
      if (!snap.exists() || (snap.data() as DemoCard).user_id !== user.id) {
        fail("Demo card not found", 404);
      }
      await updateDoc(ref, { active: false });
      return { message: "Demo card removed" } as T;
    }
  }

  if (p[0] === "concerts") {
    if (p[1] === "meta") {
      const { concerts } = await fetchCatalog();
      return {
        ...metaSeed,
        cities: [...new Set(concerts.map((c) => c.city))].sort(),
        genres: [...new Set(concerts.map((c) => c.genre))].sort(),
      } as T;
    }
    if (!p[1]) {
      const { concerts } = await fetchCatalog();
      const values = concerts.filter(
        (c) =>
          +new Date(c.end_date) > Date.now() &&
          (!q.get("q") ||
            `${c.title} ${c.artist_name} ${c.city} ${c.venue_name}`
              .toLowerCase()
              .includes(q.get("q")!.toLowerCase())) &&
          (!q.get("city") || c.city === q.get("city")) &&
          (!q.get("genre") || c.genre === q.get("genre")) &&
          (!q.has("max_price") || c.min_price <= Number(q.get("max_price"))) &&
          (!q.get("available_only") || c.available_count > 0),
      );
      return values.sort((a, c) =>
        q.get("sort")?.includes("price")
          ? (a.min_price - c.min_price) *
            (q.get("sort")?.includes("desc") || q.get("sort")?.includes("high") ? -1 : 1)
          : q.get("sort")?.includes("date")
            ? +new Date(a.date) - +new Date(c.date)
            : c.popularity - a.popularity,
      ) as T;
    }

    const { rawConcerts, artistsMap, reviews } = await fetchCatalog();
    const rawConcert = rawConcerts.find((c) => c.id === p[1]);
    if (!rawConcert) fail("Concert not found", 404);

    if (p[2] === "seats") {
      const taken = new Set(rawConcert.occupied_seats || []);
      const allSeats = buildSeats(rawConcert);
      return {
        concert_id: rawConcert.id,
        zones: rawConcert.categories.map((cat) => ({
          ...cat,
          rows: cat.rows
            .map((row) => ({
              row,
              seats: allSeats
                .filter((x) => x.category_key === cat.key && x.row === row)
                .map((x) => ({
                  id: x.seat_id,
                  category_key: x.category_key,
                  price: x.price,
                  state: taken.has(x.seat_id) ? "booked" : "available",
                })),
            }))
            .filter((r) => r.seats.length),
        })),
      } as T;
    }

    if (p[2] === "reviews") {
      const u = await requireUser();
      if (u.role !== "customer") fail("Only customers can review a concert", 403);
      if (!concertHasEnded(rawConcert)) fail("You can rate this concert after it has ended", 409);
      const userBookings = await getDocs(
        query(
          collection(db, "bookings"),
          where("user_id", "==", u.id),
          where("concert_id", "==", rawConcert.id),
        ),
      );
      if (!userBookings.docs.some((d) => (d.data() as Booking).status === "confirmed")) {
        fail("Only customers with a confirmed ticket can rate this concert", 403);
      }
      const comment = String(b.comment || "").trim();
      const rating = Number(b.rating);
      if (rating < 1 || rating > 5) fail("Choose a rating from 1 to 5 stars");
      if (comment.length < 10 || comment.length > 500) {
        fail("Please write between 10 and 500 characters about your experience");
      }
      const existing = reviews.find(
        (r) => r.concert_id === rawConcert.id && r.user_id === u.id,
      );
      if (method === "PATCH") {
        if (!existing) fail("Submit a review before updating it", 404);
        await updateDoc(doc(db, "reviews", existing.id), {
          rating,
          comment,
          updated_at: stamp(),
        });
        return { message: "Your concert feedback has been updated." } as T;
      }
      if (existing) fail("You have already rated this concert", 409);
      const reviewId = `${rawConcert.id}_${u.id}`;
      await setDoc(doc(db, "reviews", reviewId), {
        id: reviewId,
        concert_id: rawConcert.id,
        concert_title: rawConcert.title,
        user_id: u.id,
        user_name: u.full_name,
        rating,
        comment,
        created_at: stamp(),
      } satisfies ReviewDoc);
      return { message: "Thank you. Your concert feedback has been submitted." } as T;
    }

    const hydrated = hydrateConcert(rawConcert, artistsMap, reviews);
    const me = await getCurrentUserDoc();
    if (me?.role === "customer") {
      const ownReview = reviews.find((r) => r.concert_id === rawConcert.id && r.user_id === me.id);
      hydrated.my_review = ownReview
        ? {
            id: ownReview.id,
            user_name: ownReview.user_name,
            rating: ownReview.rating,
            comment: ownReview.comment,
            created_at: ownReview.created_at,
          }
        : null;
    }
    return hydrated as T;
  }

  if (p[0] === "artists") {
    const { rawArtists, concerts } = await fetchCatalog();
    if (p[1]) {
      const found = rawArtists.find((a) => a.id === p[1]);
      if (!found) fail("Artist not found", 404);
      return hydrateArtist(found, concerts) as T;
    }
    return rawArtists.map((a) => hydrateArtist(a, concerts)) as T;
  }

  if (p[0] === "coupons") {
    return (await applyCouponCode(String(b.code || ""), Number(b.subtotal))) as T;
  }

  if (p[0] === "bookings") {
    const u = await requireUser();
    if (p[1] === "mine") {
      const snap = await getDocs(
        query(collection(db, "bookings"), where("user_id", "==", u.id)),
      );
      const list = await Promise.all(
        snap.docs.map((d) => expireStaleBookingIfNeeded({ ...d.data(), id: d.id } as Booking)),
      );
      return list.sort((a, c) => +new Date(c.created_at) - +new Date(a.created_at)) as T;
    }

    if (p[1] === "hold") {
      const concertId = String(b.concert_id || "");
      const chosenIds = Array.isArray(b.seats) ? (b.seats as string[]) : [];
      if (!chosenIds.length || chosenIds.length > 10 || new Set(chosenIds).size !== chosenIds.length) {
        fail("Choose 1 to 10 unique seats");
      }
      const bookingId = uid();
      const created = await runTransaction(db, async (tx) => {
        const concertRef = doc(db, "concerts", concertId);
        const concertSnap = await tx.get(concertRef);
        if (!concertSnap.exists()) fail("Concert not found", 404);
        const raw = concertSnap.data() as ConcertDoc;
        if (+new Date(raw.date) <= Date.now()) fail("This concert has already started", 409);

        const layout = buildSeats(raw);
        const occupied = new Set(raw.occupied_seats || []);
        const chosen = chosenIds.map((key) => {
          const seat = layout.find((x) => x.seat_id === key);
          if (!seat || occupied.has(key)) fail("Seat unavailable. Please choose again", 409);
          return {
            seat_id: seat.seat_id,
            category_key: seat.category_key,
            category_name: seat.category_name,
            price: seat.price,
          };
        });

        const nextOccupied = [...occupied, ...chosenIds];
        tx.update(concertRef, {
          occupied_seats: nextOccupied,
          available_count: Math.max(0, layout.length - nextOccupied.length),
        });

        const booking: Booking = {
          id: bookingId,
          ref: `SK-${bookingId.slice(0, 8).toUpperCase()}`,
          user_id: u.id,
          customer_name: u.full_name,
          concert_id: concertId,
          concert_title: raw.title,
          artist_name: raw.artist_name,
          poster_url: image(raw.poster_url),
          venue_name: raw.venue_name,
          city: raw.city,
          date: raw.date,
          seats: chosen,
          subtotal: chosen.reduce((n, x) => n + x.price, 0),
          fee: 0,
          tax: 0,
          discount: 0,
          coupon_code: null,
          total: 0,
          status: "pending",
          hold_expires_at: new Date(Date.now() + 600000).toISOString(),
          created_at: stamp(),
          paid_at: null,
          tickets: [],
        };
        computeTotals(booking);
        tx.set(doc(db, "bookings", bookingId), booking);
        return booking;
      });
      return created as T;
    }

    const bookingRef = doc(db, "bookings", p[1]);
    const bookingSnap = await getDoc(bookingRef);
    if (!bookingSnap.exists()) fail("Booking not found", 404);
    const currentBooking = await expireStaleBookingIfNeeded({
      ...bookingSnap.data(),
      id: bookingSnap.id,
    } as Booking);
    if (currentBooking.user_id !== u.id && u.role !== "admin") fail("Booking not found", 404);

    if (!p[2]) return currentBooking as T;
    if (p[2] === "cancel") return (await cancelBookingTransaction(currentBooking.id, u)) as T;
    if (p[2] === "pay" && currentBooking.status === "confirmed") {
      return { booking: currentBooking } as T;
    }
    if (currentBooking.status !== "pending") fail("This booking is no longer pending", 409);

    if (p[2] === "coupon") {
      const codeStr = String(b.code || "");
      const result = codeStr
        ? await applyCouponCode(codeStr, currentBooking.subtotal)
        : { code: null, discount: 0 };
      const updated: Booking = {
        ...currentBooking,
        coupon_code: result.code,
        discount: result.discount,
      };
      computeTotals(updated);
      await updateDoc(bookingRef, {
        coupon_code: updated.coupon_code,
        discount: updated.discount,
        fee: updated.fee,
        tax: updated.tax,
        total: updated.total,
      });
      return updated as T;
    }

    if (p[2] === "pay") {
      if (b.simulate_failure) {
        const failed = await runTransaction(db, async (tx) => {
          const snap = await tx.get(bookingRef);
          if (!snap.exists()) fail("Booking not found", 404);
          const booking = snap.data() as Booking;
          const concertRef = doc(db, "concerts", booking.concert_id);
          const concertSnap = await tx.get(concertRef);
          if (concertSnap.exists()) {
            const c = concertSnap.data() as ConcertDoc;
            const seatIds = new Set(booking.seats.map((s) => s.seat_id));
            const nextOccupied = (c.occupied_seats || []).filter((id) => !seatIds.has(id));
            tx.update(concertRef, {
              occupied_seats: nextOccupied,
              available_count: Math.max(0, buildSeats(c).length - nextOccupied.length),
            });
          }
          tx.update(bookingRef, { status: "failed", hold_expires_at: null });
          return { ...booking, status: "failed" as const, hold_expires_at: null };
        });
        await addNotification(failed.user_id, failed.ref, "Payment failed");
        fail("Simulated payment failed. Your seats were released.", 402);
      }

      const payMethod = String(b.method || "");
      if (!["upi", "card", "netbanking"].includes(payMethod)) fail("Choose a payment method");

      let matchedCardId: string | null = null;
      if (payMethod === "card") {
        const cardNumber = String(b.card_number || "").replace(/\D/g, "");
        const cardsSnap = await getDocs(
          query(
            collection(db, "demo_cards"),
            where("number", "==", cardNumber),
            where("active", "==", true),
          ),
        );
        const cardDoc = cardsSnap.docs
          .map((d) => ({ ...d.data(), id: d.id }) as DemoCard)
          .find((item) => item.active);
        if (!cardDoc) {
          fail("Card declined. Check the card number or use an active Card Studio card.");
        }
        matchedCardId = cardDoc.id;
      }

      const confirmed = await runTransaction(db, async (tx) => {
        const snap = await tx.get(bookingRef);
        if (!snap.exists()) fail("Booking not found", 404);
        const booking = snap.data() as Booking;
        if (booking.status === "confirmed") return booking;
        if (booking.status !== "pending") fail("This booking is no longer pending", 409);

        const concertRef = doc(db, "concerts", booking.concert_id);
        const concertSnap = await tx.get(concertRef);
        if (!concertSnap.exists()) fail("Concert not found", 404);
        const c = concertSnap.data() as ConcertDoc;
        if (+new Date(c.date) <= Date.now()) fail("This concert has already started", 409);

        let paymentMethodLabel = payMethod;
        if (payMethod === "card" && matchedCardId) {
          const cardRef = doc(db, "demo_cards", matchedCardId);
          const cardSnap = await tx.get(cardRef);
          if (!cardSnap.exists()) fail("Card declined.");
          const card = cardSnap.data() as DemoCard;
          if (!card.active) fail("Card declined.");
          if (
            String(b.card_name || "")
              .trim()
              .toLowerCase() !== card.holder_name.toLowerCase()
          ) {
            fail("Payment declined. The cardholder name does not match this card.");
          }
          if (b.card_expiry !== card.expiry) fail("Payment declined. Check the card expiry date.");
          if (b.card_cvv !== card.cvv) fail("Payment declined. The security code is incorrect.");
          if (b.card_pin !== card.pin) fail("Payment declined. The card PIN is incorrect.");
          if (card.available_balance < booking.total) {
            fail(
              `Payment declined due to insufficient card balance. Available ${formatCurrency(card.available_balance)}; payment amount ${formatCurrency(booking.total)}.`,
              402,
            );
          }
          tx.update(cardRef, {
            amount_spent: card.amount_spent + booking.total,
            available_balance: card.available_balance - booking.total,
          });
          paymentMethodLabel = `card · ${card.bank} · ${card.card_type}`;
        }

        const updated: Booking = {
          ...booking,
          status: "confirmed",
          hold_expires_at: null,
          paid_at: stamp(),
          payment_method: paymentMethodLabel,
          payment_card_id: matchedCardId,
          payment_txn: `DEMO-${uid()}`,
          tickets: booking.seats.map((seat) => ({ ...seat, ticket_id: uid(), qr_token: uid() })),
        };
        tx.update(concertRef, { booked: (c.booked || 0) + booking.seats.length });
        tx.update(bookingRef, {
          status: updated.status,
          hold_expires_at: updated.hold_expires_at,
          paid_at: updated.paid_at,
          payment_method: updated.payment_method,
          payment_card_id: updated.payment_card_id,
          payment_txn: updated.payment_txn,
          tickets: updated.tickets,
        });
        return updated;
      });
      await addNotification(confirmed.user_id, confirmed.ref, "Booking confirmed");
      return { booking: confirmed } as T;
    }
  }

  if (p[0] === "wishlist") {
    const u = await requireUser();
    const list = u.wishlist || [];
    if (method === "GET") {
      const { rawArtists, concerts } = await fetchCatalog();
      const artistMap = new Map(rawArtists.map((a) => [a.id, hydrateArtist(a, concerts)]));
      const concertMap = new Map(concerts.map((c) => [c.id, c]));
      return list
        .filter((w) =>
          w.item_type === "artist" ? artistMap.has(w.item_id) : concertMap.has(w.item_id),
        )
        .map((w) => ({
          ...w,
          [w.item_type]:
            w.item_type === "artist" ? artistMap.get(w.item_id) : concertMap.get(w.item_id),
        })) as T;
    }
    const itemType = b.item_type as "artist" | "concert";
    const itemId = String(b.item_id || "");
    const existingIndex = list.findIndex((w) => w.item_type === itemType && w.item_id === itemId);
    const next = [...list];
    let added = false;
    if (existingIndex >= 0) {
      next.splice(existingIndex, 1);
    } else {
      next.push({ id: uid(), item_type: itemType, item_id: itemId, created_at: stamp() });
      added = true;
    }
    await updateDoc(doc(db, "users", u.id), { wishlist: next });
    return {
      in_wishlist: added,
      message: added ? "Saved to favourites" : "Removed from favourites",
    } as T;
  }

  if (p[0] === "notifications") {
    const u = await requireUser();
    const snap = await getDocs(
      query(collection(db, "notifications"), where("user_id", "==", u.id)),
    );
    if (method === "POST") {
      const batch = writeBatch(db);
      snap.docs.forEach((d) => batch.update(d.ref, { read: true }));
      await batch.commit();
      return { message: "Notifications marked read" } as T;
    }
    return snap.docs
      .map((d) => ({ ...d.data(), id: d.id }) as AppNotification)
      .sort((a, c) => +new Date(c.created_at) - +new Date(a.created_at)) as T;
  }

  if (p[0] === "newsletter") {
    return { message: "Subscribed! Thank you for joining ShowKart updates." } as T;
  }

  if (p[0] === "enquiries" && method === "POST") {
    const name = String(b.full_name || "").trim();
    const businessName = String(b.business_name || "").trim();
    const email = String(b.email || "")
      .trim()
      .toLowerCase();
    const phone = String(b.phone || "").trim();
    const eventName = String(b.event_name || "").trim();
    const message = String(b.message || "").trim();
    const enquiryType = String(b.enquiry_type || "");
    if (name.length < 2) fail("Please enter your full name");
    if (businessName.length < 2) fail("Please enter your business or brand name");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("Enter a valid email address");
    if (!/^[0-9+()\-\s]{8,20}$/.test(phone)) fail("Enter a valid phone number");
    if (eventName.length < 2) fail("Please select an event");
    if (!["concert", "stall", "general"].includes(enquiryType)) fail("Choose an enquiry type");
    if (
      enquiryType === "stall" &&
      (!Number.isInteger(Number(b.stalls)) || Number(b.stalls) < 1 || Number(b.stalls) > 20)
    ) {
      fail("Enter between 1 and 20 stalls");
    }
    if (message.length < 10) fail("Message must be at least 10 characters");
    const entryId = uid();
    const reference = `ENQ-${entryId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await setDoc(doc(db, "enquiries", entryId), {
      ...b,
      id: entryId,
      reference,
      full_name: name,
      business_name: businessName,
      email,
      phone,
      event_name: eventName,
      message,
      status: "received",
      created_at: stamp(),
    });
    return {
      reference,
      message: "Your stall enquiry has been received. Our team will contact you soon.",
    } as T;
  }

  if (p[0] === "admin") {
    const adminUser = await requireUser(true);
    if (p[1] === "seed" && method === "POST") {
      await ensureSeeded(true);
      return { message: "Seed check complete" } as T;
    }

    const [{ rawArtists, rawConcerts, reviews, concerts }, bookingsSnap, usersSnap] =
      await Promise.all([
        fetchCatalog(),
        getDocs(collection(db, "bookings")),
        getDocs(collection(db, "users")),
      ]);
    const allBookings = bookingsSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as Booking);
    const allUsers = usersSnap.docs.map((d) => ({ ...d.data(), id: d.id }) as UserDoc);
    const paid = allBookings.filter((bk) => bk.status === "confirmed");

    if (p[1] === "stats") {
      const category: Record<string, number> = {};
      paid.forEach((bk) =>
        bk.seats.forEach((x) => {
          category[x.category_name] = (category[x.category_name] || 0) + 1;
        }),
      );
      const concertTitleMap = new Map(rawConcerts.map((c) => [c.id, c.title]));
      const eligiblePairs = new Set(
        paid
          .filter((booking) => {
            const item = rawConcerts.find((c) => c.id === booking.concert_id);
            return item && concertHasEnded(item);
          })
          .map((booking) => `${booking.user_id}:${booking.concert_id}`),
      );
      const reviewedPairs = new Set(reviews.map((r) => `${r.user_id}:${r.concert_id}`));
      const distribution = [5, 4, 3, 2, 1].map((rating) => {
        const count = reviews.filter((r) => r.rating === rating).length;
        return {
          rating,
          count,
          percentage: reviews.length ? Math.round((count / reviews.length) * 100) : 0,
        };
      });
      return {
        revenue: paid.reduce((n, bk) => n + bk.total, 0),
        payments_count: paid.length,
        tickets_sold: paid.reduce((n, bk) => n + bk.seats.length, 0),
        customers: allUsers.filter((u) => u.role === "customer").length,
        total_bookings: allBookings.length,
        upcoming_concerts: concerts.filter((c) => !c.is_past).length,
        popular_concerts: concerts
          .map((c) => ({ title: c.title, tickets: c.booked || 0 }))
          .sort((a, c) => c.tickets - a.tickets)
          .slice(0, 5),
        category_sales: Object.entries(category).map(([catName, tickets]) => ({
          category: catName,
          tickets,
        })),
        upcoming_events: concerts
          .filter((c) => !c.is_past)
          .map((c) => ({
            id: c.id,
            title: c.title,
            city: c.city,
            date: c.date,
            sold: c.booked || 0,
            total: c.total_seats,
          })),
        review_average: reviews.length
          ? Math.round((reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length) * 10) / 10
          : null,
        review_count: reviews.length,
        review_response_rate: eligiblePairs.size
          ? Math.round(
              ([...reviewedPairs].filter((pair) => eligiblePairs.has(pair)).length /
                eligiblePairs.size) *
                100,
            )
          : 0,
        rating_distribution: distribution,
        recent_reviews: reviews
          .toSorted((a, c) => +new Date(c.created_at) - +new Date(a.created_at))
          .slice(0, 6)
          .map(({ user_id: _userId, ...review }) => ({
            ...review,
            concert_title: review.concert_title || concertTitleMap.get(review.concert_id) || "",
          })),
      } as T;
    }

    if (p[1] === "customers") {
      if (method === "POST") {
        fail("Customer accounts must sign up via /register when using Firebase Auth", 400);
      }
      if (p[2]) {
        const customer = allUsers.find((u) => u.id === p[2] && u.role === "customer");
        if (!customer) fail("Customer not found", 404);
        if (method === "DELETE") {
          await deleteDoc(doc(db, "users", customer.id));
          return { message: "Customer profile deleted" } as T;
        }
        const email = String(b.email || customer.email)
          .trim()
          .toLowerCase();
        await updateDoc(doc(db, "users", customer.id), {
          full_name: String(b.full_name || customer.full_name).trim(),
          email,
          mobile: String(b.mobile || customer.mobile),
        });
        return {
          ...customer,
          full_name: String(b.full_name || customer.full_name).trim(),
          email,
          mobile: String(b.mobile || customer.mobile),
        } as T;
      }
      return allUsers
        .filter((u) => u.role === "customer")
        .map((u) => ({
          ...u,
          bookings_count: allBookings.filter((bk) => bk.user_id === u.id).length,
          total_spent: paid
            .filter((bk) => bk.user_id === u.id)
            .reduce((n, bk) => n + bk.total, 0),
        })) as T;
    }

    if (p[1] === "enquiries") {
      const enquiriesSnap = await getDocs(collection(db, "enquiries"));
      const enquiries = enquiriesSnap.docs
        .map((d) => ({ ...d.data(), id: d.id }) as Record<string, unknown>)
        .sort((a, c) => +new Date(String(c.created_at)) - +new Date(String(a.created_at)));
      if (p[2] === "unread-count") {
        const viewed = adminUser.enquiries_viewed_at || "";
        return {
          count: enquiries.filter(
            (item) => item.enquiry_type === "stall" && String(item.created_at) > viewed,
          ).length,
        } as T;
      }
      if (p[2] === "mark-viewed") {
        await updateDoc(doc(db, "users", adminUser.id), { enquiries_viewed_at: stamp() });
        return { count: 0 } as T;
      }
      if (method === "GET") return enquiries as T;
      const enquiry = enquiries.find((item) => item.id === p[2] || item.reference === p[2]);
      if (!enquiry) fail("Enquiry not found", 404);
      if (p[3] === "status" && method === "PATCH") {
        const status = String(b.status || "");
        if (!["received", "contacted", "approved", "closed"].includes(status)) {
          fail("Choose a valid enquiry status");
        }
        await updateDoc(doc(db, "enquiries", String(enquiry.id)), { status });
        return { ...enquiry, status } as T;
      }
    }

    if (p[1] === "bookings") {
      if (p[2]) return (await cancelBookingTransaction(p[2], adminUser)) as T;
      const userMap = new Map(allUsers.map((u) => [u.id, u]));
      return allBookings
        .sort((a, c) => +new Date(c.created_at) - +new Date(a.created_at))
        .map((bk) => ({
          ...bk,
          user_name: userMap.get(bk.user_id)?.full_name,
          user_email: userMap.get(bk.user_id)?.email,
          seats: bk.seats.map((x) => x.seat_id),
          seat_count: bk.seats.length,
        })) as T;
    }

    if (p[1] === "artists") {
      if (method === "POST") {
        const id = uid();
        const artistDoc = { ...b, id } as unknown as Artist;
        await setDoc(doc(db, "artists", id), artistDoc);
        return hydrateArtist(artistDoc, concerts) as T;
      }
      const existing = rawArtists.find((a) => a.id === p[2]);
      if (!existing) fail("Artist not found", 404);
      if (method === "DELETE") {
        if (rawConcerts.some((c) => c.artist_id === existing.id)) {
          fail("Remove this artist's concerts first", 409);
        }
        await deleteDoc(doc(db, "artists", existing.id));
        return { message: "Artist deleted" } as T;
      }
      await updateDoc(doc(db, "artists", existing.id), b);
      return hydrateArtist({ ...existing, ...b } as Artist, concerts) as T;
    }

    if (p[1] === "concerts") {
      if (method === "GET") return concerts as T;
      if (method === "POST") {
        const artistFound = rawArtists.find((a) => a.id === String(b.artist_id || ""));
        if (!artistFound) fail("Artist not found", 404);
        if (+new Date(String(b.date || "")) <= Date.now()) {
          fail("Schedule concerts in the future");
        }
        if (+new Date(String(b.end_date || "")) <= +new Date(String(b.date || ""))) {
          fail("Concert ending time must be after its starting time", 409);
        }
        const id = uid();
        const categories = structuredClone(concertsSeed[0].categories) as ConcertCategory[];
        const totalSeats = buildSeats({ categories }).length;
        const newConcert: ConcertDoc = {
          ...(b as unknown as ConcertDoc),
          id,
          artist_name: artistFound.name,
          categories,
          total_seats: totalSeats,
          available_count: totalSeats,
          booked: 0,
          occupied_seats: [],
          min_price: Math.min(...categories.map((x) => x.price)),
          is_sample: true,
        };
        await setDoc(doc(db, "concerts", id), newConcert);
        return hydrateConcert(newConcert, new Map(rawArtists.map((a) => [a.id, a])), reviews) as T;
      }

      const raw = rawConcerts.find((c) => c.id === p[2]);
      if (!raw) fail("Concert not found", 404);
      if (method === "DELETE") {
        if ((raw.occupied_seats || []).length > 0) {
          fail("Cancel active bookings before deleting the concert", 409);
        }
        await deleteDoc(doc(db, "concerts", raw.id));
        return { message: "Concert deleted" } as T;
      }
      if (p[3] === "categories") {
        const updated = structuredClone(raw);
        for (const change of body as { key: string; price: number; quantity: number }[]) {
          const cat = updated.categories.find((x) => x.key === change.key);
          if (!cat) fail("Unknown category");
          if (change.price < 0 || change.quantity < 0 || change.quantity > 1000) {
            fail("Invalid price or quantity");
          }
          Object.assign(cat, change);
          for (let i = cat.rows.length; i < Math.ceil(cat.quantity / cat.seats_per_row); i++) {
            cat.rows.push(`${cat.key.toUpperCase()}-${i}-`);
          }
        }
        const layout = buildSeats(updated);
        const remaining = new Set(layout.map((x) => x.seat_id));
        const occupied = raw.occupied_seats || [];
        if (occupied.some((x) => !remaining.has(x))) {
          fail("Inventory cannot remove booked or held seats", 409);
        }
        await updateDoc(doc(db, "concerts", raw.id), {
          categories: updated.categories,
          total_seats: layout.length,
          available_count: Math.max(0, layout.length - occupied.length),
          min_price: Math.min(...updated.categories.map((x) => x.price)),
        });
        return hydrateConcert(
          { ...raw, categories: updated.categories },
          new Map(rawArtists.map((a) => [a.id, a])),
          reviews,
        ) as T;
      }

      if (b.date !== raw.date && +new Date(String(b.date || "")) <= Date.now()) {
        fail("An event cannot be rescheduled into the past", 409);
      }
      if (+new Date(String(b.end_date || raw.end_date)) <= +new Date(String(b.date || raw.date))) {
        fail("Concert ending time must be after its starting time", 409);
      }
      await updateDoc(doc(db, "concerts", raw.id), b);
      return hydrateConcert(
        { ...raw, ...b } as ConcertDoc,
        new Map(rawArtists.map((a) => [a.id, a])),
        reviews,
      ) as T;
    }
  }

  fail("This Firebase action is unavailable", 404);
}
