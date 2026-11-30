# RouteRoller

Ride your Strava segments, routes and past activities on a Bluetooth smart trainer.
The app follows the route's real elevation profile and sends the gradient to your
trainer, so climbs get harder and descents get easier. When you finish, it uploads
the ride to Strava as a Virtual Ride.

No install and no dependencies: it's a static web app that runs in Chrome.

## What you need

- **Google Chrome** (or Microsoft Edge) on your Mac. Safari has no Web Bluetooth.
- A smart trainer that supports **Bluetooth FTMS**. Most trainers from about 2020 on do:
  Wahoo KICKR / KICKR CORE (current firmware), Tacx Neo / Flux, Elite, Saris, JetBlack,
  Zwift Hub, Van Rysel, and others.
- Optional: a Bluetooth heart-rate strap.
- **Close Zwift and other trainer apps first.** A trainer usually accepts only one controlling app at a time.
- macOS: allow Chrome to use Bluetooth (System Settings → Privacy & Security → Bluetooth).

## Start it

Double-click `start.command`. If macOS blocks it, right-click → Open. Or run this in Terminal:

```bash
ruby -run -e httpd . -p 8000 --bind-address=127.0.0.1
```

Then open <http://localhost:8000> in Chrome.

## Put it online (use it on iPad, no Terminal needed)

Free hosting on GitHub Pages. No coding tools needed, everything happens in the browser.

1. Create a free account at <https://github.com/signup>.
2. Click **+** (top right) → **New repository**. Name it `routeroller`, keep it **Public**, click **Create repository**.
3. On the new repository page, click **uploading an existing file**. In Finder, open the RouteRoller folder,
   select everything (⌘A) and drag it onto the page. All files sit at the top level, no folders. Wait for the upload, then click **Commit changes**.
4. Go to **Settings → Pages**. Under *Branch*, choose `main` and `/ (root)`, then **Save**.
   After a minute or two your app is live at `https://YOUR-USERNAME.github.io/routeroller/`.
5. In your Strava API settings (<https://www.strava.com/settings/api>), change
   **Authorization Callback Domain** to `YOUR-USERNAME.github.io`. Strava always allows localhost too,
   so the local version keeps working.

The repository contains no keys or passwords. Your Strava keys stay in each browser's storage,
so enter them once on each device.

**Install on the Mac:** open the address in Chrome and click the install icon at the right end of the address bar,
or ⋮ → *Cast, save and share* → *Install page as app*. RouteRoller then has its own icon in the Dock.

**On the iPad:** Safari and Chrome on iPad can't use Bluetooth from web pages. Install the free
**Bluefy – Web BLE Browser** from the App Store, open your app's address there, and bookmark it.

**Updating later:** upload changed files the same way (step 3). The site updates within a few minutes.

## One-time Strava setup

1. Go to <https://www.strava.com/settings/api> and create an app (any name and website).
2. Set **Authorization Callback Domain** to `localhost`.
3. Copy the **Client ID** and **Client Secret** into the app's Strava panel, then click **Connect with Strava**.
   Allow all requested permissions, including uploads.

Keys and tokens are stored only in this browser's localStorage and are sent only to Strava.
New Strava API apps are limited to your own account (one athlete), which is all you need here.

No Strava connection? Export a GPX from any Strava route or activity (⋯ → Export GPX) and use the **GPX file** tab.
`test-climb.gpx` is a ready-made test route.

## Riding

1. Pick a starred segment, saved route or recent activity, or paste any Strava segment/route/activity link.
2. Connect your trainer (or click **Use** on the Simulator to try it without hardware: ↑/↓ change power).
3. Set your weight and the **trainer difficulty**. It scales the gradient sent to the trainer, like
   Zwift's setting. 100% means a 10% climb feels like 10%. Speed always uses the real gradient.
4. Press **Start ride**. Space pauses. At the end, upload to Strava or download a `.tcx` file.

## How it works

| File | Role |
|---|---|
| `strava.js` | OAuth plus Strava API calls (streams, lists, upload). Strava allows browser calls, so there's no backend. |
| `route.js` | GPX/stream parsing, resampling every 10 m, elevation smoothing, gradient |
| `trainer.js` | Bluetooth FTMS: request control, *Set Indoor Bike Simulation* (gradient, Crr, Cw), live power/cadence; HR strap; simulator |
| `physics.js` | Virtual speed from power, gradient, mass, aero and rolling resistance |
| `recorder.js` | 1 Hz recording → TCX |
| `profile.js` | Gradient-coloured elevation profile |
| `app.js` | UI and ride loop |

## Known limitations

- Trainers with only the older proprietary Wahoo or Tacx protocols (no FTMS) aren't supported yet.
- Strava segment streams can be coarse. Elevation is smoothed, and gradients are capped at ±25%.
- The uploaded activity is marked *Virtual Ride* / trainer, so it won't land on outdoor segment leaderboards.
