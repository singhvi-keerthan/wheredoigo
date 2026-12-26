import type { Metadata } from "next";
import { notFound } from "next/navigation";

// DRAFT. Nothing links here, and the live site answers "not found", until
// Keerthan has approved the wording and answered the lines marked "To confirm".
// It describes the app as it will be at launch: logins AFTER ACCOUNT_KEY_UPGRADE
// is on, no Google content saved, place sharing and the Maps import. Check each
// against the code before publishing, and link this page from the sign-up sheet.
// Then: set APPROVED to true, remove the draft note, and link it.
//
// Every statement below describes what the code does. If one of these changes,
// change the page with it: lib/loginKeys.ts and lib/sync/db.ts (logins, places),
// app/api/photo (photos), app/api/decide and lib/askLog.ts (Ask), app/api/places
// (Google), lib/ratelimit.ts (addresses), app/api/account (deletion).
const APPROVED = false;

export const metadata: Metadata = {
  title: "Privacy — wheredoigo",
  description: "What this app keeps, where it keeps it, and how to delete it.",
  robots: { index: false, follow: false },
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="text-[17px] font-semibold" style={{ color: "var(--text-primary)" }}>
        {title}
      </h2>
      <div className="mt-2 flex flex-col gap-3">{children}</div>
    </section>
  );
}

function Confirm({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="rounded-[10px] px-3 py-2"
      style={{ background: "var(--bg-elevated)", border: "1px dashed var(--s-favorite)" }}
    >
      <strong style={{ color: "var(--text-primary)" }}>To confirm:</strong> {children}
    </p>
  );
}

export default function PrivacyPage() {
  if (!APPROVED && process.env.VERCEL_ENV === "production") notFound();

  return (
    <main className="h-dvh overflow-y-auto" style={{ background: "var(--bg-base)", color: "var(--text-secondary)" }}>
      <article className="mx-auto max-w-[640px] px-5 pb-[max(4rem,env(safe-area-inset-bottom))] pt-[max(2.5rem,env(safe-area-inset-top))] text-[15px] leading-relaxed">
        {!APPROVED && (
          <p className="mb-6 text-[13px] font-semibold" style={{ color: "var(--s-favorite)" }}>
            Draft, not approved yet
          </p>
        )}
        <h1
          className="text-[30px] font-medium leading-tight"
          style={{ fontFamily: "var(--font-display)", color: "var(--text-primary)" }}
        >
          Privacy
        </h1>
        <p className="mt-3">
          wheredoigokeerthan is a map of places to eat, made and run by Keerthan. You can look at his public map without
          an account. This page covers what is kept when you use the app, where it goes, and how to delete it.
        </p>

        <Section title="What you save">
          <p>
            Your browser keeps your places, ratings, spending, visits, notes, tags and photos, and who you went with if
            you add that. To add a new place, sign in or connect with a Sync phrase. You can restore a backup while
            signed out. While connected, Sync copies your saved places and photos to our server so you can use them on
            other devices.
          </p>
          <p>
            Your map is private. Other people using the app can’t see it. Keerthan’s own map is public, including photos
            he adds directly to a place. He chooses which of his visit photos appear there, one by one, and a change
            shows once it has synced. Keerthan runs the app and could technically read what is on the server.
          </p>
          <p>
            Your browser also keeps a key so you stay signed in, and can keep your phone number and recovery phrase.
            Signing out stops Sync on that device and clears the saved phone number and recovery phrase. The browser still
            keeps your map and the last account key. Anyone who can use that browser can open the map, and that key can
            still open the account while it exists. A downloaded backup includes your saved places and the photos already loaded on this
            device. It can contain older photo links that give access to your account, so keep it private.
          </p>
        </Section>

        <Section title="Your account">
          <p>
            You sign up with a phone number and a password. We don’t check the number, and we never call or message it.
            We store its last 10 digits, encrypted, and Keerthan can read them. A map made with only a Sync phrase has
            no number on file.
          </p>
          <p>
            Your password and recovery phrase stay in your browser. The app uses them to make a sign-in key and sends
            that key to our server. The database uses a scrambled code made from the key to identify your account. Older
            photos can still have the original sign-in key in their private storage address. If your phone account has a
            recovery phrase, we also keep an encrypted copy of the sign-in key so the phrase can get you back in.
          </p>
          <p>
            We record when your account was created and when it last signed in or uploaded changes. A cookie remembers
            your browser for up to 400 days, so you can keep syncing if someone on your internet connection is guessing
            passwords.
          </p>
        </Section>

        <Section title="Your location">
          <p>
            Your browser asks before sharing your location. The app uses it to show where you are and to suggest places
            near you.
          </p>
          <p>
            For nearby results and some place searches, our server can send Google your location or the area shown on your
            map. The app keeps no separate history of where you browse. If you save a pin where you are, that spot is
            saved with the place. If you save a restaurant from the deck and Swiggy didn’t give its position, the app
            first saves the location the deck was using, which can be yours. It then looks the restaurant up on Google and uses the position it finds,
            or a rough point in the restaurant’s area. If it finds neither, the first location stays.
          </p>
        </Section>

        <Section title="When you use Ask">
          <p>
            Our server can send your question to Anthropic, whose AI model turns it into filters. If that isn’t available,
            the app matches the words itself. Your saved places, notes and phone number are not sent with it.
          </p>
          <p>
            To fix bad answers, we keep the question, the filters or error it led to, and the time. We don’t record who
            asked, but anything personal you type can still appear there, so please leave it out. Entries more than 30
            days old are removed during a cleanup that runs as people use Ask or the deck.
          </p>
        </Section>

        <Section title="Sharing and importing">
          <p>
            Sharing a place from your map shares its name and a Google Maps link, or copies the link. Your notes, visits
            and photos are not included. Sharing from Keerthan’s map can also share, or copy, a link to that place on
            his public map, where its public photos can be seen.
          </p>
          <p>
            If you import a Google Maps list, the file is read in your browser. The names or Google place codes in it,
            and your location or the area on your map, can go to Google to find each place. The places you choose are
            then saved like any other.
          </p>
        </Section>

        <Section title="Other companies involved">
          <ul className="flex list-disc flex-col gap-2 pl-5">
            <li>
              <strong style={{ color: "var(--text-primary)" }}>Google</strong> provides the map and place details. The
              map loads in your browser, so Google sees your internet address and the area you look at. It also gets
              what you type in place search, Maps links you paste, areas you ask about, and which saved place you open
              or check the hours of. We don’t save its ratings, photos, prices or opening hours with your places. Places
              saved before this page existed can still hold older copies, which go the next time the place is changed.
            </li>
            <li>
              <strong style={{ color: "var(--text-primary)" }}>Anthropic</strong> can receive the question you type into Ask.
            </li>
            <li>
              <strong style={{ color: "var(--text-primary)" }}>Vercel</strong> runs the app and stores your photos in
              private storage.
            </li>
            <li>
              <strong style={{ color: "var(--text-primary)" }}>Neon</strong> hosts the database with your account and
              places.
            </li>
            <li>
              <strong style={{ color: "var(--text-primary)" }}>Fontshare</strong> provides the fonts. Your browser loads
              them from there, so it sees your internet address.
            </li>
            <li>
              <strong style={{ color: "var(--text-primary)" }}>Swiggy</strong> supplies the new restaurants in the deck.
              Our server uses Keerthan’s Swiggy sign-in to send it search words and a location: yours, the map’s, or a
              default point in Bengaluru. An area you pick can be one of the search words. The app can also send the top card’s restaurant and the same
              location by itself, to fetch more details. “Find on Swiggy” sends the saved
              place’s name and position. We log the search words, area, time, number of results or error, and a location
              rounded to about a kilometre, but not who searched. This log is cleaned up with the Ask one. Restaurant
              photos can load straight from Swiggy, so it sees your internet address. “Open in Swiggy” takes you to
              Swiggy.
            </li>
          </ul>
          <p>
            The server, database and photo storage are in the United States. The app has no ads and no trackers, and we
            don’t sell your information.
          </p>
        </Section>

        <Section title="Keeping the app safe">
          <p>
            To stop password guessing and overuse, we count requests against your internet address or a short code for
            your account. Counts more than a day old are cleared every so often as the app is used. Vercel hosts the
            app’s activity logs. They can include your internet address, and error entries can include parts of what a
            service sent back. When we log something about an account, we use the short code.
          </p>
        </Section>

        <Section title="Deleting things">
          <p>
            To delete your account, open the menu, find Sync, and choose “Delete account”. This removes your places,
            visits, notes, tags, photos and phone number from our server, and your sign-in and recovery phrase stop
            working. It can’t be undone. Deleting your account leaves any Ask questions and
            deck searches in the log until the cleanup removes those more than 30 days old, and request counts until
            theirs.
          </p>
          <p>
            Your devices keep their own copy and stop syncing. To remove that too, clear this site’s data in your
            browser, and delete any backups you downloaded.
          </p>
          <p>
            We keep a scrambled code for the deleted account and the date, so an old device can’t bring it back. If you
            sign up again on a device that still has a copy, Sync can upload those places and photos again. If you reuse
            the same login, the deletion code is cleared, and another device that was offline can also upload changes it
            still had waiting. The database can be rolled back for up to 6 hours after a change.
          </p>
          <p>
            If you remove a photo while signed in, we delete its file from the server once the change has synced, unless
            another place or visit on your map still uses it. If you remove it while signed out, the file can stay on
            the server. If you remove a whole place, it disappears from your map, but a copy can stay on the server
            until you delete your account. Write to us if you want it gone sooner.
          </p>
        </Section>

        <Section title="Questions and requests">
          <p>
            Write to{" "}
            <a href="mailto:singhvikeerthan@gmail.com" className="underline" style={{ color: "var(--text-primary)" }}>
              singhvikeerthan@gmail.com
            </a>{" "}
            to see, correct or delete what we hold about you, to withdraw your permission, or to complain about how your
            data is handled.
          </p>
          <Confirm>the date this page starts to apply. It will be the day it goes live.</Confirm>
        </Section>
      </article>
    </main>
  );
}
