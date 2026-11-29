# Anchor — Frontend (4-Slide Deck + Script)

*Each slide below has: the bullets to put on the slide, then a **Script** — what to say out loud (~30–45s each). Total speaking time ≈ 2.5–3 min.*

---

## SLIDE 1 — Frontend Tech Stack & Why

**On the slide:**
- **React Native + Expo** — one codebase, a *real native* iOS app (not a web view)
- **TypeScript** — type safety across 18 screens
- **Custom Dev Client (not Expo Go)** — because we ship our own native modules
- **EAS Build → TestFlight** — cloud-built, signed, already live for testers

> **Script:**
> "My part of the project is the front end — the mobile app the user actually touches. It's built with React Native and Expo, which let us write one codebase that compiles to a *real* native iOS app, not a website wrapped in a shell. We used TypeScript throughout for type safety, since the app has 18 screens. One important point: we couldn't use the standard Expo Go app, because Anchor ships with our own custom native modules — so we build a custom development client. And it's not just running locally: we build it in the cloud with EAS and it's already live on TestFlight for real testers."

---

## SLIDE 2 — Architecture

**On the slide:**
- **`App.tsx` = single source of truth** — owns `token`, `user`, `sessions`
- State flows **down** to every screen; screens call **back up** to update it
- **Navigation** = a screen-name switch with animated fade transitions (no heavy nav library)
- Clean separation: `screens/` · `components/` · `store/` · `api/` · `modules/`

```
App.tsx ──┬── screens/      (18 UI screens)
          ├── components/   (Card, Drawer, Timer…)
          ├── store/        (data models & helpers)
          ├── api/client.ts (one HTTP wrapper + auth)
          └── modules/      (custom native Swift code)
```

> **Script:**
> "Architecturally, we kept it simple and centralized. One file — `App.tsx` — is the single source of truth: it owns who's logged in, the user profile, and their sessions. That state flows down to every screen, and screens call back up when something changes. Instead of a heavy navigation library, navigation is just a screen-name switch with smooth fade transitions. The codebase is cleanly separated: UI lives in `screens` and `components`, our data models in `store`, all networking in a single `api` client, and our native code is isolated in `modules`. So the data flow is very easy to reason about — there's exactly one place that knows the app's state."

---

## SLIDE 3 — Key Packages & Our Custom Native Modules

**On the slide:**

*External packages:*
- **react-native-nfc-manager** — scan NFC tag → verify physical presence
- **expo-notifications** — daily nudges, in-session, streak & goal alerts
- **Google / Apple Sign-In** + **async-storage** (login & token storage)

*Our own native Swift modules (the standout):*
- **anchor-screen-time** — blocks distracting apps via Apple Screen Time
- **anchor-live-activity** — live timer on Lock Screen & Dynamic Island

> **Script:**
> "On top of React Native we used a few key packages, each tied to a real feature. The headline one is `nfc-manager` — it reads a physical NFC tag to verify the user is actually at their study spot. `expo-notifications` powers our reminders and alerts, and we added Google and Apple sign-in to make login frictionless.
> But the part I'm most proud of is that we wrote our *own* native iOS modules in Swift. Most projects only glue together ready-made packages — but app-blocking and Live Activities don't exist as off-the-shelf libraries. So we built `anchor-screen-time`, which blocks distracting apps through Apple's Screen Time system, and `anchor-live-activity`, which shows the running focus timer right on the Lock Screen and Dynamic Island, even when the app is closed. That's what makes Anchor feel like a premium, real iOS app."

---

## SLIDE 4 — Implementation & How It Connects

**On the slide:**
- **One secure API client** — every screen calls `apiFetch()`, never raw fetch
- **JWT auth with auto token-refresh** — users stay logged in seamlessly
- **Resilient sessions** — recovers a session if the app is killed mid-focus
- **The handoff:** frontend ↔ backend over a **REST API secured with JWT**

> **Script:**
> "Finally, a few implementation highlights. All networking goes through a single API client, so every screen calls one function instead of raw fetch — and that client handles authentication automatically. We use JWT tokens with silent refresh, so users almost never get logged out unexpectedly. We also handle the tricky case where the app is killed in the middle of a focus session — on relaunch it detects that and either finishes or resumes it.
> And to connect to the rest of the system: the front end talks to the backend through a REST API, secured with those JWT tokens — that's the single handoff point between my part and the backend the team will cover next. So in short: a real native iOS app, with custom Apple integrations, already shipped to TestFlight. Thank you."

---

## Quick delivery tips
- **Slide 3 is your moment** — slow down and emphasize the custom native modules; that's what sets you apart.
- Keep the "connection" point to the **one line** on Slide 4 — the backend team covers the rest.
- If you're short on time, the cuttable slide is **Slide 2** (architecture) — you can summarize it in one sentence on Slide 1.
- If asked "why not Expo Go / why not Redux?": *Expo Go can't load our custom Swift modules; and for an app this size, one state owner is simpler than Redux with zero boilerplate.*
