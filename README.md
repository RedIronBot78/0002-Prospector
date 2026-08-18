# ProspectorMap

**Fast, offline terrain maps for field prospecting and geological work.**

ProspectorMap is a Windows desktop app that puts detailed USGS terrain, topo, and
satellite imagery on your computer so it works **with no internet** — in the
truck, at camp, or deep in a canyon with zero bars. Download an area once and it
renders instantly, every time.

It is general-purpose: nothing is tied to a single mineral, method, or place. It
ships ready for **Arizona**, and you can draw and download **any area** on the
map.

---

## Installing

1. Double-click **`ProspectorMap-Setup-1.0.0.exe`**.
2. Choose where to install it (or accept the default) and click through the
   installer. A desktop shortcut and Start-menu entry are created for you.
3. Launch **ProspectorMap** from the desktop or Start menu.

That's it — there is nothing else to set up. No accounts, no command line.

> Windows may show a "Windows protected your PC" SmartScreen notice for a new
> app. Click **More info → Run anyway** to continue.

---

## First time you open it

The map opens over Arizona. Because nothing is downloaded yet, you'll see a
**Welcome** card. The app is most useful after you cache an area for offline use:

### Download an area for offline use

1. Click **⬇ Download** (top-right) — or press **D**.
2. Choose a **Map layer**:
   - **Terrain Hillshade** — shaded relief; reveals ridgelines, drainages, and
     subtle ground structure. *(best starting layer)*
   - **Topographic Map** — contours, roads, water, place names.
   - **Satellite Imagery** — aerial/satellite for ground-truthing.
3. Choose the **Area to download**:
   - **Region preset** — e.g. all of Arizona.
   - **Draw on map** — close the dialog, drag a rectangle over exactly the
     ground you care about, then confirm. *(recommended — smallest, fastest)*
   - **Current view** — whatever is on screen right now.
4. Set the **Detail (zoom range)**. Higher max zoom = more detail = more tiles.
   The dialog shows a live **tile count and size estimate**, and warns you if a
   job is large.
5. Click **Start Download**. You'll see progress, speed, and an ETA. You can
   **Pause**, **Resume**, or **Cancel** anytime — downloads **resume where they
   left off**, even after closing the app.

When it finishes, that area renders from your computer with no connection needed.

> **Tip:** Drawing a tight rectangle around your claim or prospect and pulling a
> high zoom level there gives you crisp detail for a tiny download.

---

## Using the map

- **Pan:** click-drag, or arrow keys.
- **Zoom:** mouse wheel, double-click, the **+ / –** buttons, or the `+` / `-`
  keys.
- **3D tilt & rotate:** **right-click-drag** (or hold **Ctrl** and drag).
- **Search:** the box up top accepts either
  - a place name (e.g. *Prescott, AZ*), or
  - a coordinate pair `lat, lng` (e.g. `34.5, -111.9`) to fly straight there.
- **Layers panel** (**▤ Layers** or **P**): turn terrain layers on/off and set
  each layer's opacity. "Future Layers" (claims, waypoints, etc.) are shown as
  coming-soon placeholders.
- **Status bar** (bottom): live cursor latitude/longitude, **ground elevation**,
  zoom, bearing, pitch, and the active layer mode. A scale bar (miles + km) sits
  in the lower-left.

### Online fallback

When you pan into ground you haven't downloaded, ProspectorMap will quietly pull
live tiles **if** you have internet — so the map is never blank online. Offline,
those areas simply stay dark until you download them. You can turn the online
fallback off in the **Layers** panel to stay fully offline.

---

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| **L** | Cycle terrain layer mode (hillshade → topo → imagery) |
| **1 / 2 / 3** | Toggle hillshade / topo / imagery |
| **D** | Open the Download panel |
| **A** | Enter / exit *draw area* mode |
| **P** | Toggle the Layers panel |
| **N** | Reset north & pitch (face up, flat) |
| **R** | Reset to the region overview |
| **+ / −** | Zoom in / out |
| **Arrow keys** | Pan the map |
| **?** | Show the in-app shortcuts list |
| **Esc** | Cancel drawing / close panels |

---

## Where your data is stored

Everything lives under your Windows user profile:

```
C:\Users\<you>\AppData\Roaming\ProspectorMap\
├── tiles\               downloaded map tiles (one .mbtiles file per layer)
├── prospector.db        your settings, saved regions, download history
└── prospectormap.log    a plain-text activity/error log
```

- Your downloads are **yours** and stay on your machine. Uninstalling the app
  does **not** delete this folder, so reinstalling keeps your cached maps.
- To reclaim space, you can delete files in the `tiles\` folder (each is one
  layer you can simply re-download later).

---

## Troubleshooting

- **Some areas are dark / blank.** That ground isn't downloaded and you're
  offline. Download it (press **D**) or connect to the internet to use the live
  fallback.
- **Elevation shows `--`.** The elevation lookup needs internet and is skipped
  offline; it returns automatically when you're connected.
- **A download had a few "failed" tiles.** Harmless — occasional tiles time out.
  Re-running the same download fills only the missing ones.

---

*Map data: USGS / The National Map. Geocoding: © OpenStreetMap contributors.*
