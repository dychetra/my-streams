# My Streams: personal audio player for iPhone + CarPlay

A home-screen web app. No Mac, no Xcode, and no Apple fees are needed.

## What's in the folder

| File | What it does |
|---|---|
| `index.html` | The screen layout |
| `style.css` | Dark theme, large buttons |
| `app.js` | All the logic: playing, reconnecting, lock-screen/CarPlay controls, editing the list |
| `streams.json` | The default stream list (used until you edit the list on the phone) |
| `manifest.webmanifest`, `icons/` | Make "Add to Home Screen" look and behave like an app |
| `sw.js` | Keeps a copy of the app files so it opens fast on a weak signal |

## 1. Put it online (https is required)

The iPhone only installs and runs it properly from an **https://** address. Upload the whole
folder to any static host, for example:

- **Cloudflare Pages:** dash.cloudflare.com → Workers & Pages → Create → Pages →
  *Upload assets* → drag in the `stream-player` folder. You get `https://<name>.pages.dev`.
- **GitHub Pages:** push the folder to a repo → Settings → Pages → Deploy from branch.

## 2. Install on the iPhone

1. Open the https address in **Safari** (not Chrome; only Safari can add web apps on iOS).
2. Share button → **Add to Home Screen** → Add.
3. Open **Streams** from the home screen.

## 3. Add your streams

- On the phone: tap **+ Add**, enter a name and the stream address (`https://…`, `.m3u8` / MP3 / AAC).
  The list is saved on the phone.
- Or edit `streams.json` before uploading. That file is only used until the first edit on the phone.
  After that, use **••• → Reset to default list** to reload it.
- **••• → Back up list** downloads your list as a file; **Restore** loads it back.

Only `https://` stream addresses are accepted. iOS blocks `http://` audio inside an https app.
If a station only offers `http://`, look for its https address on the station's website.

## YouTube videos

**Play now (no saving):** paste any YouTube link in the box at the top and tap **Paste** (paste and play in
one tap) or **Play**. Switch videos as often as you like. At the end of a video YouTube shows suggestions;
tapping one plays it in the same player. **Save to my list** keeps whichever video is on screen.

**Saved list:**
Paste a YouTube link with **+ Add** (`youtube.com/watch?v=…`, `youtu.be/…`, `youtube.com/live/…`,
`/shorts/…`) or a playlist link (`youtube.com/playlist?list=…`). It plays in YouTube's official embedded player at the top of the screen, and the
YouTube thumbnail becomes its picture. Live YouTube broadcasts work the same way: use the link
of the live video itself. The YouTube home page, channel pages (`youtube.com/@name`) and searches
are not videos, so the app refuses them. In the YouTube app: open the video → **Share** → **Copy link**.
You can type addresses without `https://`; the app adds it.

Limits set by YouTube and Apple:

- **The app must stay open on screen.** YouTube stops embedded video when the phone locks or you
  switch apps. Background play is a YouTube Premium feature of the YouTube app.
- **No video on CarPlay.** Apple does not allow video on the car screen for any app.
- **Some videos are blocked from embedding** by their owner. The app then shows
  "The owner does not allow this video to play outside YouTube".

Starting a YouTube item stops any radio stream, and starting a radio stream closes the video.

## YouTube search (needs your own free key)

Type words in the top box and tap **Go** to search; tap a result to play it, **+** to save it.
Tick **Live now only** for live broadcasts. Only videos that are allowed to play in other apps are shown.

**Create the key once (on a computer, about 5 minutes):**
1. Go to https://console.cloud.google.com and sign in with your Google account.
2. Create a project (any name, e.g. "My Streams").
3. **APIs & Services → Library** → search **YouTube Data API v3** → **Enable**.
4. **APIs & Services → Credentials → Create credentials → API key**. Copy the key (starts with `AIza`).
5. Click the key to restrict it:
   - *Application restrictions* → **Websites** → add `https://dychetra.github.io/*`
   - *API restrictions* → **Restrict key** → tick **YouTube Data API v3** → Save.
6. On the iPhone: Streams → **•••** → **YouTube search key** → paste → **Save key**.

The key is stored only on the phone, not on the website or in GitHub. No billing account is needed.
Free limit: 10,000 units a day; each search page costs 100, so about **100 searches a day**.
The limit resets at midnight US Pacific time (about 3 pm Cambodia time). Pasting links keeps working.

## Website shortcuts (TV channel pages)

Some TV channels (for example Channel 3 at `https://ch3plus.com/live`) only play on their own website.
Add them with **+ Add**, paste the page address, and tick **Website shortcut**. Tapping the item pauses
anything playing in Streams and opens the page in Safari. **Next / Previous** (and the steering-wheel
buttons) skip website shortcuts, so Safari never opens by itself while you drive.

## 4. In the car

1. Start a stream on the phone, then connect to CarPlay (cable or wireless).
2. CarPlay's **Now Playing** screen shows the stream name and artwork.
3. Steering-wheel / screen controls:
   - **Play / Pause:** pauses and resumes. After more than 30 seconds paused, it reconnects
     so you hear the live broadcast, not old buffered audio.
   - **Next / Previous:** switches to the next or previous stream in your list.

The app does **not** get its own icon on the CarPlay screen. Apple only allows that for native
apps with the CarPlay entitlement. You start the stream on the phone, then control it from the car.

## How it handles problems

| Situation | What happens |
|---|---|
| Signal drops / stream errors | Reconnects automatically after 1, 2, 4, 8, 16, then 30 s; gives up after 8 tries |
| Buffering for more than 15 s | Treated as a dead connection, then reconnects |
| Phone call, Siri, headphones unplugged | Pauses and shows "Paused (interrupted)". Press play (phone or steering wheel) to resume |
| iOS refuses to restart without a tap | Shows "Tap ▶ to start" |

## Known limits

- iOS can stop a background web app after a long time, or under low-memory conditions. A native
  app holds on better. If playback stops in the background, reopen the app and tap ▶.
- YouTube plays as video in the open app only. It is not a background audio source for the car.

## Test on the PC

Run `python -m http.server 5210 --directory stream-player` from Downloads and open
http://localhost:5210 in Chrome or Edge.
