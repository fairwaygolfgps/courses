# Fairway course data

Static golf course data for the Fairway app, built from
[OpenStreetMap](https://www.openstreetmap.org) (issue #4). The app reads it
first, so searches and imports don't hit the volunteer-run Nominatim and
Overpass servers for every user.

## Files

| Path | What |
|---|---|
| `index.json` | Every course in the covered regions: `[type, id, name, lat, lon, holes, city, state, zip]`. `holes` = distinct numbered holes the app can use; 0 = outline only. The place is the course's OpenStreetMap address where it has one, else the US Census zip area holding it (town from GeoNames), else the nearest GeoNames postal code; islands GeoNames doesn't cover get just the country. |
| `courses/<type>/<id>.json` | Every course: its outline and its holes, greens, tees and fairways as fetched from OpenStreetMap (Overpass JSON with geometry packed as deltas in 1e-7 degrees (full OSM precision) in `g`: `[lat0, lon0, dlat1, dlon1, …]`), plus its edit in `edit`. The app and the editor both read it. |
| `LICENSE.txt` | ODbL notice. |
| `editor/` | The web editor (see below). |
| `edits/<type>/<id>.json` | Your fixes, saved by the editor and applied by the build. |

Each course file holds exactly what the app's own Overpass query keeps for that
course (same boundary and distance rules as `OSMImporter.importCourse`), so the
app builds it with its existing code.

## Building

```sh
python3 build.py                 # all regions in regions.json
python3 build.py HK DO MX-ROO    # just these, for testing
python3 build.py --max-age 0     # refetch every region (default reuses copies under 7 days old)
python3 -m http.server 8765 -d site
```

Then launch the app (Debug) with `-courseDataURL http://127.0.0.1:8765/`.

One Overpass query per region, 5 s apart, retried with back-off when the
server is busy. `.github/workflows/build.yml` refetches OpenStreetMap every 3 months (the
weekly runs in between only rebuild from the cache) and deploys to
GitHub Pages.

## Regions

`regions.json`: the 50 US states and DC, the Caribbean islands and Bermuda,
Quintana Roo (Cancún, Riviera Maya) and Hong Kong. Add a region with an
Overpass area filter, such as `area["ISO3166-1"="CA"]`.

## Editing courses

Open the editor at <https://fairwaygolfgps.github.io/courses/editor/>.

1. Find a course by name, town, state or zip (each result shows its town, state and zip). It opens from this site's copy (from the last
   build), with your saved edits on top; **Reload from OpenStreetMap** fetches
   it live instead, with neighbouring courses' features in grey, and keeps
   unsaved changes. The layers button (top right of the map) switches the
   satellite imagery: sources are photographed in different years, so when a
   course has changed, try another one. The table shows each hole's
   line, green and tee as the app will match them.
   A club with several courses (Eisenhower Park's Red, White and Blue) is
   split the way the app splits it, by the course name in each hole line's
   ref or description ("01 Blue", "Red Course"); pick one under **Course**.
   Lines you number or draw join the course shown.
2. Fix what's missing:
   - **Number a hole line:** click an orange (unnumbered) line, set Hole and Par.
   - **Hole line** tool: click the tee, any dogleg points, then the middle of the green.
   - **Green / Tee** tools: click around the edge, or click once for a quick round one.
   - **Mapped as:** an area tagged as the wrong thing (say a green mapped as a
     fairway) can be switched between green, tee and fairway. The panel says
     which hole a green or tee is matched to: a green goes to the hole line
     ending nearest it (within 180 m), a tee to the line starting nearest it.
   - **A hole's green, tee and fairways:** select the hole line, then Pick each
     one and click it on the map (fairways: click to add or remove, then Done).
     Picks are saved as `fairwaygps:green`, `fairwaygps:tee` and
     `fairwaygps:fairways` tags on the hole line, and the app uses them instead
     of matching by distance. Auto goes back to matching. With a hole selected,
     drawing a green or tee assigns it to that hole.
   - **A hole played two ways** (two greens, or two sets of tees): give each
     line its own route, such as Hole `6 Left` and `6 Right` (or `6A`, `6B`).
     Each tee box plays to the green of the line starting nearest it, and the
     watch picks the route from where you stand on the tee.
   - **Move points:** select a line or shape, then drag its points; drag a
     small midpoint to add one, double-click a point to delete it. Moving an
     OpenStreetMap feature swaps in your copy (the original shows red, and
     Restore on it undoes the moves); holes that picked it keep it.
   - **Reverse** a hole line that runs green to tee (its number should sit at the tee).
   - **Remove** anything wrong; removed OpenStreetMap features can be restored.
3. **Save** commits `edits/<type>/<id>.json` here, and the build publishes it
   within a few minutes, from cached map data with no new OpenStreetMap queries.

Keyboard: H hole, G green, T tee, S select, Enter finish, Backspace undo point, Esc cancel.

Saving needs a fine-grained GitHub token, created while signed in as this
repo's owner: Repository access → only this repo; Permissions → Contents: Read
and write. Paste it under Settings in the editor; it stays in that browser.

Edits apply on top of OpenStreetMap, so later OSM improvements still come
through. A removed or renumbered OSM feature that changes upstream may need
another look.

## License

Data © OpenStreetMap contributors, available under the
[Open Database License](https://opendatacommons.org/licenses/odbl/1-0/). The
hosted files stay under the ODbL.
Town and zip names in `index.json` come from [GeoNames](https://www.geonames.org)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) and US Census zip
areas (public domain).
