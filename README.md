# ProspectorMap

**The best available picture of the ground, offline, for field prospecting.**

ProspectorMap is a Windows desktop app built around one idea: don't just cache
map *pictures* — download the best **elevation data** that exists for your
ground. Across much of the US, USGS has lidar-mapped the bare earth at
**1-meter resolution**; ProspectorMap finds that data for your area, downloads
it, and turns it into fast offline terrain you can shade, tilt into 3D, and
read elevations from — with no signal in the field.

It is general-purpose: nothing is tied to a single mineral, method, or place.

---

## Installing

1. Double-click **`ProspectorMap-Setup-1.0.0.exe`**.
2. Choose where to install it (or accept the default) and click through. A
   desktop shortcut and Start-menu entry are created.
3. Launch **ProspectorMap**.

No accounts, no command line, nothing else to set up.

> Windows may show a "Windows protected your PC" SmartScreen notice for a new
> app. Click **More info → Run anyway** to continue.

---

## Getting terrain (the main thing)

1. Find your area of interest on the map (search box up top takes a place name
   or `lat, lng`).
2. Press **A** and drag a rectangle over the ground you care about.
3. The Download panel opens and checks USGS coverage for that exact area. It
   reports plainly what it found, for example:
   - *"Best available terrain: 1-meter lidar-derived bare-earth DEM (lidar
     bare-earth)"* — with resolution, coverage, file count, and download size
     shown up front, **before** anything downloads.
   - If lidar hasn't reached that area yet, it says so and offers the best
     lower-resolution elevation instead.
4. Click **Download terrain**. Two phases run:
   - **Downloading** a few large source files (resumable — pause, cancel, or
     close the app and it picks up where it left off);
   - **Building terrain tiles** from them (local, quick).
5. Done. Hillshade switches on automatically, and that ground now works fully
   offline: shaded relief, 3D (press **T**), and live elevation readout all
   come from the data on your disk.

**Tip:** keep drawn areas prospect-sized. Lidar source files are ~300 MB per
10 km cell — a tight rectangle around your claim usually means one or two
files. The panel always shows the size before you commit, and an **Advanced**
section lets you pick a smaller, lower-resolution dataset instead.

### Reference maps (optional pictures)

Topo sheets and satellite imagery are still useful context. The Download
panel's **Reference maps** tab caches them for offline use the traditional
way. They're treated as pictures — the terrain itself comes from elevation
data.

---

## Using the map

- **Pan:** click-drag or arrow keys. **Zoom:** wheel, double-click, `+`/`-`.
- **3D:** press **T** (needs downloaded terrain), then right-click-drag to
  tilt and rotate. **N** resets north/flat.
- **Layers panel** (**P**): hillshade intensity, 3D toggle, online relief
  preview, topo/imagery visibility and opacity.
- **Status bar:** live cursor position, **ground elevation** (read from your
  downloaded data when available — works offline; falls back to the USGS web
  service online), zoom, bearing, pitch, and active view.

### Where the map picture comes from

- Ground you've downloaded → renders from **your local terrain data**. Always
  available, fast, offline.
- Everywhere else → a live USGS relief preview and reference layers stream in
  **if** you're online, so browsing is never blank at home. Offline, only
  your downloaded ground lights up.

---

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| **L** | Cycle view (terrain → topo → imagery) |
| **1 / 2 / 3** | Toggle hillshade / topo / imagery |
| **T** | Toggle 3D terrain |
| **D** | Open the Download panel |
| **A** | Draw an area for download |
| **P** | Toggle the Layers panel |
| **N** | Reset north & pitch |
| **R** | Reset to region overview |
| **+ / −** | Zoom in / out |
| **Arrows** | Pan |
| **?** | Shortcut list |
| **Esc** | Cancel drawing / close panels |

---

## Where your data is stored

```
C:\Users\<you>\AppData\Roaming\ProspectorMap\
├── terrain\source\      the elevation data itself (USGS DEM files)
├── tiles\               terrain display tiles + cached reference maps
├── prospector.db        settings, saved regions, terrain records
└── prospectormap.log    plain-text activity log
```

- Everything stays on your machine. Uninstalling does **not** delete this
  folder, so reinstalling keeps your terrain.
- The `terrain\source\` DEM files are the valuable part — they're the actual
  measured ground, kept so future tools (slope, contours, better shading) can
  reuse them without re-downloading.

---

## Troubleshooting

- **"Higher-resolution lidar-derived terrain is not available for this
  area."** USGS simply hasn't published 1-meter lidar there yet. The app
  offers the best data that does exist (usually 10 m).
- **Some ground is dark offline.** It isn't downloaded. Draw a box over it
  (press **A**) while you have internet.
- **A download stopped (connection dropped, laptop slept).** Reopen the panel
  and run the same area again — finished files are kept, partial files resume
  where they stopped.
- **Elevation shows `--`.** The cursor is outside your downloaded terrain and
  you're offline. Inside downloaded ground it always works.

---

*Elevation data & imagery: USGS 3D Elevation Program / The National Map.
Geocoding: © OpenStreetMap contributors.*
