# Crumbs Mobile Native Share Wrapper

`mobile/android-share/` is an Android Kotlin wrapper around `https://crumbsbypixel.vercel.app/` with a transparent `ShareReceiverActivity` (`Theme.Crumbs.TransparentShare`).

## How Invisible Background Sharing Works
1. When you tap **Share → crumbs** in Instagram, Myntra, Facebook Marketplace, Chrome, or any app, Android opens `ShareReceiverActivity` transparently.
2. `ShareReceiverActivity` sends the link in a background thread to `POST https://crumbsbypixel.vercel.app/api/capture` with `Bearer <capture_token>` and `defer_enrichment: true`.
3. It shows a brief `"Saved to crumbs"` Toast and immediately exits (`finish()`), so you never leave your scrolling app.

## Building the APK
The Android SDK is required to compile the APK (not installed on this machine yet):
1. Open `mobile/android-share/` in **Android Studio** (or install the Android SDK via `android sdk install platforms/android-35 build-tools/35.0.0`).
2. Run **Build → Build Bundle(s) / APK(s) → Build APK(s)** (or `./gradlew assembleDebug`).
3. Install `app/build/outputs/apk/debug/app-debug.apk` on your Android phone.
4. Copy a capture token once from `https://crumbsbypixel.vercel.app/settings` the first time you share a link.
