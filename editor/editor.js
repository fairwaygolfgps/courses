// Fairway course editor (issue #4).
//
// Loads a course's features live from OpenStreetMap (the same query the app
// makes), overlays your saved edits from this repo, and lets you number hole
// lines and add holes, greens and tees. Saving commits
// edits/<type>/<id>.json to the repo, and the build publishes it.
"use strict";

const REPO = "fairwaygolfgps/courses";
const BRANCH = "main";
const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
];
const FEATURES = ["hole", "green", "tee", "fairway"];
// Same thresholds as the app (OSMImporter).
const GREEN_MATCH_M = 180, TEE_MATCH_M = 150, BOUNDARY_MARGIN_M = 100, FALLBACK_RADIUS_M = 2500;
const TOKEN_KEY = "fairwayEditorToken";
const FAIRWAY_NEAR_M = 140;
// Tags on a hole line naming its green, tee and fairways (feature ids). The
// app uses them instead of matching by distance.
const ASSIGN = { green: "fairwaygps:green", tee: "fairwaygps:tee", fairway: "fairwaygps:fairways" };

const $ = (id) => document.getElementById(id);

// MARK: State

let index = [];            // [type, id, name, lat, lon, holes]
let course = null;         // {type, id, name, center: [lat, lon]}
let osm = new Map();       // id -> OSM feature {id, tags, points: [[lat, lon]], inScope}
let edit = null;           // the edit document being worked on
let editSha = null;        // its blob sha in the repo, for updates
let dirty = false;
let selected = null;       // feature id
let tool = "select";
let drawing = [];          // [[lat, lon]] while drawing
let picking = null;        // {kind, hole} while picking a hole's green, tee or fairways
let drawFor = null;        // hole line a green or tee being drawn is assigned to
let routing = null;        // the course shown, at a complex of several (Blue / Red / White)

// MARK: Map

const map = L.map("map", { zoomControl: true, maxZoom: 21 }).setView([30, -40], 3);
// Imagery dates differ by source and place: when a course has changed, another
// source may show the new layout.
const DATA_CREDIT = " · Data © OpenStreetMap contributors (ODbL)";
const imagery = {
  "Esri": L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 21, maxNativeZoom: 19,
    attribution: "Imagery © Esri, Maxar, Earthstar Geographics" + DATA_CREDIT,
  }),
  "Esri Clarity": L.tileLayer("https://clarity.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 21, maxNativeZoom: 19,
    attribution: "Imagery © Esri, Maxar, Earthstar Geographics" + DATA_CREDIT,
  }),
  "USGS NAIP (US)": L.tileLayer.wms("https://imagery.nationalmap.gov/arcgis/services/USGSNAIPImagery/ImageServer/WMSServer", {
    layers: "USGSNAIPImagery", format: "image/jpeg", maxZoom: 21,
    attribution: "Imagery: USDA NAIP via USGS" + DATA_CREDIT,
  }),
  "New York State": L.tileLayer.wms("https://orthos.its.ny.gov/arcgis/services/wms/Latest/MapServer/WMSServer", {
    layers: "0", format: "image/jpeg", maxZoom: 21,
    attribution: "Imagery: NYS ITS GIS" + DATA_CREDIT,
  }),
};
const savedImagery = localStorage.getItem("fairway-imagery");
(imagery[savedImagery] || imagery["Esri"]).addTo(map);
L.control.layers(imagery, null, { position: "topright" }).addTo(map);
map.on("baselayerchange", e => localStorage.setItem("fairway-imagery", e.name));
const featureLayer = L.layerGroup().addTo(map);
const drawLayer = L.layerGroup().addTo(map);

// MARK: Geometry (ported from OSMImporter.swift)

function distance(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function centroid(points) {
  const ring = points.length > 1 && distance(points[0], points[points.length - 1]) < 1 ? points.slice(0, -1) : points;
  const lat = ring.reduce((s, p) => s + p[0], 0) / ring.length;
  const lon = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  return [lat, lon];
}

function stitch(polylines) {
  const remaining = polylines.filter((p) => p.length >= 2).map((p) => p.slice());
  const rings = [];
  while (remaining.length) {
    let ring = remaining.shift();
    let extended = true;
    while (extended) {
      extended = false;
      if (ring.length > 2 && distance(ring[0], ring[ring.length - 1]) < 15) break;
      for (let i = 0; i < remaining.length; i++) {
        const line = remaining[i];
        const start = ring[0], end = ring[ring.length - 1];
        if (distance(end, line[0]) < 15) ring = ring.concat(line.slice(1));
        else if (distance(end, line[line.length - 1]) < 15) ring = ring.concat(line.slice().reverse().slice(1));
        else if (distance(start, line[line.length - 1]) < 15) ring = line.slice(0, -1).concat(ring);
        else if (distance(start, line[0]) < 15) ring = line.slice().reverse().slice(0, -1).concat(ring);
        else continue;
        remaining.splice(i, 1);
        extended = true;
        break;
      }
    }
    if (ring.length >= 4 && distance(ring[0], ring[ring.length - 1]) < 25) rings.push(ring);
  }
  return rings;
}

function inside(point, ring) {
  let result = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[0] > point[0]) !== (b[0] > point[0])) {
      const crossing = (b[1] - a[1]) * (point[0] - a[0]) / (b[0] - a[0]) + a[1];
      if (point[1] < crossing) result = !result;
    }
  }
  return result;
}

function distanceToRing(point, ring) {
  const latScale = 111320, lonScale = 111320 * Math.cos(point[0] * Math.PI / 180);
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const px = (point[1] - a[1]) * lonScale, py = (point[0] - a[0]) * latScale;
    const bx = (b[1] - a[1]) * lonScale, by = (b[0] - a[0]) * latScale;
    const len2 = bx * bx + by * by;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
    best = Math.min(best, Math.hypot(px - t * bx, py - t * by));
  }
  return best;
}

/** A rough circle, for a one-click green or tee. */
function circle(center, radius, sides = 14) {
  const pts = [];
  const latM = 111320, lonM = 111320 * Math.cos(center[0] * Math.PI / 180);
  for (let i = 0; i < sides; i++) {
    const a = (2 * Math.PI * i) / sides;
    pts.push([center[0] + (radius * Math.sin(a)) / latM, center[1] + (radius * Math.cos(a)) / lonM]);
  }
  pts.push(pts[0]);
  return pts;
}

/** Like OSMImporter.alternateRank: 6 = 0, 6A = 1, 6B = 2. A hole's lowest
 *  rank is its main route; the others are second routes to their own greens. */
function alternateRank(tags) {
  const ref = (tags.ref || "").toUpperCase();
  const tokens = ref.split(/[^A-Z0-9]+/).filter(Boolean);
  if (tokens.includes("B") || /\dB$/.test(ref)) return 2;
  if (tokens.includes("A") || /\dA$/.test(ref)) return 1;
  return 0;
}

/** "Left" for "6 Left": one of two routes on a hole (OSMImporter.routeName). */
function routeName(tags) {
  const word = (tags.ref || "").split(/[^A-Za-z0-9]+/).find((t) => /^(left|right)$/i.test(t));
  return word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : "";
}

/** "6", or "6 Left" / "6B" for one of two routes. */
function holeLabel(tags) {
  const n = holeNumber(tags);
  if (!n) return "";
  const route = routeName(tags);
  return route ? `${n} ${route}` : String(n) + ["", "A", "B"][alternateRank(tags)];
}

function holeNumber(tags) {
  for (const key of ["ref", "name"]) {
    const digits = (tags[key] || "").replace(/\D/g, "");
    if (digits) return parseInt(digits, 10);
  }
  return 0;
}

/** "Blue" from refs like "01 Blue" or "04 Blue A", or a description of "Red
 *  Course": the course a hole belongs to at a complex of several
 *  (OSMImporter.holeQualifier). */
const QUALIFIER_IGNORED = new Set(["hole", "course", "golf", "par", "tee", "green", "front", "back", "middle", "mid", "left", "right"]);
function holeQualifier(tags) {
  for (const key of ["ref", "description"]) {
    for (const token of (tags[key] || "").split(/[^\p{L}\p{N}]+/u)) {
      if (!token || /^\d+$/.test(token) || token.length === 1) continue;
      if (/^[AB]\d+$/i.test(token) || /^\d+[AB]$/i.test(token)) continue;
      if (QUALIFIER_IGNORED.has(token.toLowerCase())) continue;
      return token[0].toUpperCase() + token.slice(1).toLowerCase();
    }
  }
  return null;
}

function midpoint(points) { return points[Math.floor(points.length / 2)]; }

/** The courses of a complex, as the app splits them (OSMImporter.splitVariants):
 *  each name with 6 or more hole lines, at least two of them. A line with no
 *  name joins the nearest course. Null for a single course. */
function routings(lines) {
  const grouped = new Map(), loose = [];
  for (const f of lines) {
    const q = holeQualifier(f.tags);
    if (q) grouped.set(q, [...(grouped.get(q) || []), f]); else loose.push(f);
  }
  const names = [...grouped.keys()].filter((k) => grouped.get(k).length >= 6).sort();
  if (names.length < 2) return null;
  const of = new Map();
  for (const name of names) for (const f of grouped.get(name)) of.set(f.id, name);
  const near = (p, name) => Math.min(...grouped.get(name).map((f) => distance(p, midpoint(f.points))));
  for (const f of loose) {
    const p = midpoint(f.points);
    of.set(f.id, names.reduce((a, b) => (near(p, b) < near(p, a) ? b : a)));
  }
  return { names, of };
}

/** The routings of the open course's live hole lines. */
function courseRoutings() {
  return routings(features().filter((f) => f.inScope && !f.removed && f.tags.golf === "hole"));
}

/** A ref that keeps the line on its course: "4 Blue A" for 4A on the Blue,
 *  unless its description already names the course. */
function refInRouting(value, tags) {
  if (!routing || !value || holeQualifier({ description: tags.description }) === routing) return value;
  const m = value.match(/^(\d+)\s*(.*)$/);
  return m ? `${m[1]} ${routing}${m[2] ? " " + m[2] : ""}` : value;
}

// MARK: Course list

async function loadIndex() {
  try {
    const response = await fetch("../index.json", { cache: "no-cache" });
    const data = await response.json();
    index = data.courses.slice().sort((a, b) => a[2].localeCompare(b[2]));
    $("index-status").textContent = `${index.length.toLocaleString()} courses · data from ${data.generated.slice(0, 10)}`;
  } catch (error) {
    $("index-status").textContent = "Couldn't load the course list.";
  }
}

function fold(text) {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** "East Meadow, NY 11554" from an index row's city, state and zip (fields 6–8). */
function placeOf(c) {
  const [city, state, zip] = [c[6] || "", c[7] || "", c[8] || ""];
  const tail = [state, zip].filter(Boolean).join(" ");
  return [city, tail].filter(Boolean).join(", ");
}

function showResults() {
  const tokens = fold($("search").value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const list = $("results");
  list.innerHTML = "";
  if (!tokens.length) return;
  // Matches the name, town, state or zip: "eisenhower ny", "11020".
  const matches = index.filter((c) => {
    const n = fold(`${c[2]} ${c[6] || ""} ${c[7] || ""} ${c[8] || ""}`);
    return tokens.every((t) => n.includes(t));
  }).slice(0, 60);
  for (const c of matches) {
    const li = document.createElement("li");
    li.innerHTML = `<span></span><small></small>`;
    li.firstChild.textContent = c[2];
    const holes = c[5] ? `${c[5]} numbered holes` : "No holes mapped";
    li.lastChild.textContent = [placeOf(c), holes].filter(Boolean).join(" · ");
    li.onclick = () => openCourse(c);
    list.appendChild(li);
  }
  if (!matches.length) list.innerHTML = `<li class="hint">No courses match.</li>`;
}

// MARK: Loading a course

/** Tries each Overpass server in turn (two rounds), showing progress. A busy
 *  server often answers in 30–60 s, so each gets up to 75 s. */
async function overpass(query) {
  let lastError;
  for (let round = 0; round < 2; round++) {
    for (const server of OVERPASS) {
      const host = server.split("/")[2];
      const started = Date.now();
      const ticker = setInterval(() => {
        setStatus(`Loading from OpenStreetMap (${host}, ${Math.round((Date.now() - started) / 1000)} s)…`);
      }, 1000);
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 75000);
      try {
        const response = await fetch(server, { method: "POST", body: new URLSearchParams({ data: query }), signal: abort.signal });
        if (!response.ok) throw new Error(`${host} answered ${response.status}`);
        const data = await response.json().catch(() => { throw new Error(`${host} is busy`); });
        if (data.remark && !data.elements?.length) throw new Error(`${host}: ${data.remark}`);
        return data.elements;
      } catch (error) {
        lastError = error.name === "AbortError" ? new Error(`${host} timed out`) : error;
      } finally {
        clearInterval(ticker);
        clearTimeout(timer);
      }
    }
  }
  throw lastError;
}

/** Hosted course files pack geometry as deltas in 1e-7 degrees. */
function unpack(packed) {
  const points = [];
  let lat = 0, lon = 0;
  for (let i = 0; i + 1 < packed.length; i += 2) {
    lat += packed[i]; lon += packed[i + 1];
    points.push({ lat: lat / 1e7, lon: lon / 1e7 });
  }
  return points;
}

/** The course as the last build saw it: OpenStreetMap features as fetched
 *  (before edits), from this site. Null if it has no file. */
async function hostedElements(type, id) {
  const response = await fetch(`../courses/${type}/${id}.json`, { cache: "no-cache" });
  if (!response.ok) return null;
  const data = await response.json();
  if (data.version !== 2) return null;
  for (const e of data.elements) {
    if (e.g) { e.geometry = unpack(e.g); delete e.g; }
    for (const m of e.members || []) if (m.g) { m.geometry = unpack(m.g); delete m.g; }
  }
  return { elements: data.elements, generated: data.generated };
}

/** Everything around the course, live: the same query the app makes when it
 *  has no hosted copy. Includes neighbouring courses' features (grey). */
async function liveElements(type, id, lat, lon) {
  const r = 4500, dLat = r / 111320, dLon = r / (111320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const bbox = `${lat - dLat},${lon - dLon},${lat + dLat},${lon + dLon}`;
  const query = `[out:json][timeout:45];(${type}(id:${id});` +
    FEATURES.map((g) => `way["golf"="${g}"](${bbox});`).join("") + `);out geom;`;
  return overpass(query);
}

/** Replaces the map data, keeping the edit (saved or not) on top. */
function useElements(elements) {
  const { type, id } = course;
  osm = new Map();
  const outline = elements.find((e) => e.type === type && e.id === id);
  const rings = outline ? boundaryRings(outline) : [];
  for (const e of elements) {
    const golf = e.tags?.golf;
    if (!FEATURES.includes(golf) || !e.geometry) continue;
    osm.set(e.id, { id: e.id, tags: e.tags, points: e.geometry.map((p) => [p.lat, p.lon]) });
  }
  markScope(rings);
  if (outline) drawOutline(rings, outline);
}

function showSource(text) {
  $("data-source").textContent = text;
}

async function openCourse(entry) {
  if (dirty && !confirm("Discard unsaved changes?")) return;
  const [type, id, name, lat, lon] = entry;
  course = { type, id, name, center: [lat, lon] };
  edit = null; editSha = null; dirty = false; selected = null; osm = new Map(); routing = null;
  if (outlineLayer) { outlineLayer.remove(); outlineLayer = null; }
  $("picker").hidden = true;
  $("course").hidden = false;
  $("save-bar").hidden = false;
  $("course-name").textContent = name;
  $("course-place").textContent = placeOf(entry);
  showSource("");
  setStatus("Loading…");
  map.setView(course.center, 16);
  render();

  const blank = { version: 1, course: { type, id, name }, tags: {}, removed: [], added: [] };
  try {
    const [hosted, saved] = await Promise.all([hostedElements(type, id).catch(() => null), loadEdit()]);
    if (hosted) {
      useElements(hosted.elements);
      showSource(`Map data from ${hosted.generated.slice(0, 10)}. Neighbouring courses aren't shown; Reload to see them.`);
    } else {
      setStatus("Loading from OpenStreetMap…");
      useElements(await liveElements(type, id, lat, lon));
      showSource("Map data live from OpenStreetMap.");
    }
    edit = saved || blank;
    fitCourse();
    setStatus(saved ? "Loaded your saved edits." : "");
  } catch (error) {
    setStatus(`Couldn't load the course: ${error.message}. Try again in a minute.`);
    edit = blank;
  }
  render();
}

$("reload-osm").onclick = async () => {
  if (!course) return;
  const { type, id, center } = course;
  $("reload-osm").disabled = true;
  try {
    useElements(await liveElements(type, id, center[0], center[1]));
    showSource(`Map data live from OpenStreetMap (${new Date().toLocaleTimeString()}), with neighbouring courses in grey.`);
    setStatus(dirty ? "Reloaded. Your unsaved changes are kept." : "Reloaded.");
  } catch (error) {
    setStatus(`Couldn't reload: ${error.message}. The map data you had is kept.`);
  } finally {
    $("reload-osm").disabled = false;
    render();
  }
};

function boundaryRings(outline) {
  const lines = [];
  if (outline.type === "way" && outline.geometry?.length >= 4) {
    const pts = outline.geometry.map((p) => [p.lat, p.lon]);
    if (distance(pts[0], pts[pts.length - 1]) < 15) lines.push(pts);
  } else if (outline.type === "relation") {
    for (const m of outline.members || []) {
      if (m.type === "way" && (!m.role || m.role === "outer") && m.geometry?.length >= 2) {
        lines.push(m.geometry.map((p) => [p.lat, p.lon]));
      }
    }
  }
  return stitch(lines);
}

/** Which OSM features the app would count as this course's (same rules). */
function markScope(rings) {
  const inRings = (f) => f.points.some((p) => rings.some((r) => inside(p, r) || distanceToRing(p, r) <= BOUNDARY_MARGIN_M));
  let scoped = rings.length ? [...osm.values()].filter(inRings) : [];
  if (!scoped.some((f) => f.tags.golf === "hole")) {
    scoped = [...osm.values()].filter((f) => f.points.some((p) => distance(course.center, p) <= FALLBACK_RADIUS_M));
  }
  const ids = new Set(scoped.map((f) => f.id));
  for (const f of osm.values()) f.inScope = ids.has(f.id);
}

let outlineLayer = null;
function drawOutline(rings, outline) {
  if (outlineLayer) outlineLayer.remove();
  if (rings.length) {
    outlineLayer = L.polygon(rings, { color: "#fff", weight: 2, dashArray: "6 6", fill: false, interactive: false }).addTo(map);
  } else if (outline.type === "node") {
    outlineLayer = L.circleMarker([outline.lat, outline.lon], { radius: 6, color: "#fff" }).addTo(map);
  }
}

function fitCourse() {
  const pts = features().filter((f) => f.inScope !== false).flatMap((f) => f.points);
  if (outlineLayer && outlineLayer.getBounds) map.fitBounds(outlineLayer.getBounds(), { padding: [20, 20] });
  else if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [20, 20] });
}

async function loadEdit() {
  const path = `edits/${course.type}/${course.id}.json`;
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    const response = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}?ref=${BRANCH}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }, cache: "no-store",
    });
    if (response.status === 404) return null;
    if (response.ok) {
      const file = await response.json();
      editSha = file.sha;
      const bytes = Uint8Array.from(atob(file.content.replace(/\n/g, "")), (c) => c.charCodeAt(0));
      return JSON.parse(new TextDecoder().decode(bytes));
    }
  }
  // No token, or the API refused: the published copy (may lag a few minutes).
  const response = await fetch(`../${path}`, { cache: "no-cache" });
  return response.ok ? response.json() : null;
}

// MARK: Features with edits applied

/** Every feature as shown: OSM with tag changes, plus yours. */
function features() {
  if (!edit) return [...osm.values()].map((f) => ({ ...f, source: "osm" }));
  const removed = new Set(edit.removed);
  const list = [];
  // A reversed line goes right after the OSM way it replaces, as in build.py.
  const replacing = new Map(edit.added.filter((a) => a.tags.source_way).map((a) => [a.tags.source_way, a]));
  const asFeature = (a) => ({ id: a.id, tags: a.tags, points: a.geometry.map((p) => [p.lat, p.lon]), source: "yours", inScope: true });
  for (const f of osm.values()) {
    const change = edit.tags[String(f.id)];
    let tags = f.tags;
    if (change) {
      tags = { ...tags };
      for (const [k, v] of Object.entries(change)) { if (v === "" || v == null) delete tags[k]; else tags[k] = v; }
    }
    list.push({ ...f, tags, source: "osm", removed: removed.has(f.id) });
    const copy = removed.has(f.id) && replacing.get(String(f.id));
    if (copy) list.push({ ...asFeature(copy), inScope: f.inScope });
  }
  for (const a of edit.added) {
    if (!(a.tags.source_way && osm.has(Number(a.tags.source_way)) && removed.has(Number(a.tags.source_way)))) list.push(asFeature(a));
  }
  return list;
}

function assignedIds(line, kind) {
  const value = line.tags[ASSIGN[kind]];
  if (value == null || value === "") return null;
  return value.split(";").map((v) => parseInt(v.trim(), 10)).filter((v) => !Number.isNaN(v));
}

/** The shapes a hole line could use, keyed for lookup. */
function shapeContext() {
  const all = features().filter((f) => !f.removed);
  const shape = (f) => ({ f, c: centroid(f.points) });
  const live = all.filter((f) => f.inScope);
  const byId = new Map(all.filter((f) => f.tags.golf !== "hole").map((f) => [f.id, shape(f)]));
  return {
    live, byId,
    greens: live.filter((f) => f.tags.golf === "green").map(shape),
    tees: live.filter((f) => f.tags.golf === "tee").map(shape),
    fairways: live.filter((f) => f.tags.golf === "fairway").map(shape),
  };
}

/** A line's green, tee and fairways as the app picks them: assigned ones
 *  (even outside the course), else nearest by distance. */
function lineParts(line, ctx) {
  const nearest = (point, shapes, max) => {
    let best = null, bestD = Infinity;
    for (const s of shapes) { const d = distance(point, s.c); if (d < bestD) { best = s; bestD = d; } }
    return bestD <= max ? best : null;
  };
  const pick = (kind) => {
    const ids = assignedIds(line, kind);
    const found = ids && ids.length ? ctx.byId.get(ids[0]) : null;
    return found && found.f.tags.golf === kind ? found : null;
  };
  const start = line.points[0], end = line.points[line.points.length - 1];
  const assignedGreen = pick("green"), assignedTee = pick("tee");
  const fairwayIds = assignedIds(line, "fairway");
  const fairways = fairwayIds
    ? fairwayIds.map((id) => ctx.byId.get(id)).filter((s) => s && s.f.tags.golf === "fairway")
    : ctx.fairways.filter((s) => line.points.some((p) => distance(p, s.c) < FAIRWAY_NEAR_M));
  return {
    line, start, end,
    green: assignedGreen || nearest(end, ctx.greens, GREEN_MATCH_M), greenSet: !!assignedGreen,
    tee: assignedTee || nearest(start, ctx.tees, TEE_MATCH_M), teeSet: !!assignedTee,
    fairways, fairwaysSet: !!fairwayIds,
    par: line.tags.par || "",
  };
}

function yardsOf(r) {
  return Math.round(distance(r.tee ? r.tee.c : r.start, r.green ? r.green.c : r.end) * 1.0936);
}

/** Per hole number: the line, its green, tee and fairways, as the app would. */
function holeStatus() {
  const ctx = shapeContext();
  // Like the app: per number, the first line of the lowest rank (6 before
  // 6A before 6B) is the main route; the rest are second routes.
  const byNumber = new Map(), others = new Map();
  const split = courseRoutings();
  const shown = split && split.names.includes(routing) ? routing : split?.names[0];
  for (const f of ctx.live) {
    if (f.tags.golf !== "hole") continue;
    if (split && split.of.get(f.id) !== shown) continue;
    const n = holeNumber(f.tags);
    if (n < 1 || n > 36) continue;
    const current = byNumber.get(n);
    if (!current) byNumber.set(n, f);
    else if (alternateRank(f.tags) < alternateRank(current.tags)) {
      others.set(n, [...(others.get(n) || []), current]);
      byNumber.set(n, f);
    } else others.set(n, [...(others.get(n) || []), f]);
  }
  const top = Math.max(18, ...byNumber.keys());
  const rows = [];
  for (let n = 1; n <= top; n++) {
    const line = byNumber.get(n);
    rows.push(line ? { n, ...lineParts(line, ctx) } : { n });
  }
  // Like the app: a green claimed by several holes stays with the hole that
  // picked it, else the one whose line ends closest; the others fall back to
  // their line's end.
  const claims = new Map();
  for (const r of rows) if (r.green) claims.set(r.green.f.id, [...(claims.get(r.green.f.id) || []), r]);
  const rank = (r) => (r.greenSet ? -1 : distance(r.end, r.green.c));
  for (const list of claims.values()) {
    list.sort((a, b) => rank(a) - rank(b));
    for (const r of list.slice(1)) { r.lostGreen = r.green; r.green = null; }
  }
  for (const r of rows) if (r.line) r.yards = yardsOf(r);
  // Second routes (6B) get rows of their own, right after their hole.
  const withRoutes = [];
  for (const r of rows) {
    withRoutes.push(r);
    for (const line of (others.get(r.n) || []).sort((a, b) => alternateRank(a.tags) - alternateRank(b.tags))) {
      const route = { n: r.n, route: holeLabel(line.tags) || `${r.n}*`, ...lineParts(line, ctx) };
      route.yards = yardsOf(route);
      withRoutes.push(route);
    }
  }
  return withRoutes;
}

/** Parts for any hole line, including one not used in the table. */
function partsFor(line) {
  return holeStatus().find((r) => r.line?.id === line.id) || lineParts(line, shapeContext());
}

// MARK: Rendering

const STYLE = {
  hole: { color: "#ffd60a", weight: 3 },
  green: { color: "#34c759", fillColor: "#34c759", fillOpacity: 0.35, weight: 2 },
  tee: { color: "#64d2ff", fillColor: "#64d2ff", fillOpacity: 0.4, weight: 2 },
  fairway: { color: "#a8e063", fillColor: "#a8e063", fillOpacity: 0.12, weight: 1 },
};

function render() {
  featureLayer.clearLayers();
  // Fairways underneath, then hole lines, which end in the middle of their
  // green: greens and tees go on top so they stay clickable.
  const layer = { fairway: 0, hole: 1, green: 2, tee: 3 };
  const list = features().sort((a, b) => (layer[a.tags.golf] ?? 0) - (layer[b.tags.golf] ?? 0));
  // The selected hole's green, tee and fairways get a white outline.
  const sel = list.find((f) => f.id === selected && f.tags.golf === "hole" && !f.removed);
  const split = courseRoutings();
  if (split && !split.names.includes(routing)) routing = split.names[0];
  if (!split) routing = null;
  renderRoutingPicker(split);
  const elsewhere = (f) => split && f.tags.golf === "hole" && split.of.has(f.id) && split.of.get(f.id) !== routing;
  const parts = new Set();
  if (sel && edit) {
    const p = partsFor(sel);
    if (p.green) parts.add(p.green.f.id);
    if (p.tee) parts.add(p.tee.f.id);
    for (const fw of p.fairways) parts.add(fw.f.id);
  }
  for (const f of list) {
    const golf = f.tags.golf;
    const base = STYLE[golf];
    if (!base) continue;
    const style = { ...base };
    if (!f.inScope) Object.assign(style, { color: "#8e8e93", fillColor: "#8e8e93", opacity: 0.6 });
    if (golf === "hole" && f.inScope && !holeNumber(f.tags)) Object.assign(style, { color: "#ff9f0a", dashArray: "6 5" });
    if (f.source === "yours") Object.assign(style, { weight: base.weight + 1.5 });
    if (elsewhere(f)) Object.assign(style, { color: "#c7c7cc", opacity: 0.45, weight: 2, dashArray: "2 6" });
    if (f.removed) Object.assign(style, { color: "#ff453a", fillColor: "#ff453a", dashArray: "4 6", fillOpacity: 0.05 });
    // While picking: candidates blue, the hole's current ones white.
    if (picking && golf === picking.kind && !f.removed) Object.assign(style, { color: "#0a84ff", weight: base.weight + 1.5, opacity: 1 });
    if (parts.has(f.id)) Object.assign(style, { color: "#ffffff", weight: base.weight + 2, opacity: 1 });
    if (f.id === selected) Object.assign(style, { color: "#ff2d55", weight: base.weight + 2 });
    const shape = golf === "hole" ? L.polyline(f.points, style) : L.polygon(f.points, style);
    shape.on("click", (event) => {
      if (picking) { L.DomEvent.stop(event); pickFeature(f); }
      else if (tool === "select") { L.DomEvent.stop(event); select(f.id); }
    });
    shape.addTo(featureLayer);
    if (f.id === selected && !f.removed && edit && tool === "select" && !picking) addHandles(f, shape);
    if (golf === "hole" && f.inScope && !f.removed && !elsewhere(f)) {
      const n = holeNumber(f.tags);
      L.marker(f.points[0], { opacity: 0, interactive: false })
        .bindTooltip(n ? holeLabel(f.tags) : "?", { permanent: true, direction: "center", className: `hole-label${n ? "" : " unnumbered"}` })
        .addTo(featureLayer);
    }
  }
  renderTable();
  renderSelection();
  renderSummary();
}

function renderRoutingPicker(split) {
  $("routing-row").hidden = !split;
  if (!split) return;
  const select = $("routing");
  const html = split.names.map((n) => `<option>${n}</option>`).join("");
  if (select.innerHTML !== html) select.innerHTML = html;
  select.value = routing;
}

function renderTable() {
  const body = document.querySelector("#holes tbody");
  body.innerHTML = "";
  if (!edit) return;
  for (const row of holeStatus()) {
    const tr = document.createElement("tr");
    const mark = (ok) => ok ? `<span class="ok">✓</span>` : `<span class="no">—</span>`;
    const set = (ok, isSet) => ok && isSet ? `<span class="set" title="Picked">✓</span>` : mark(ok);
    if (row.route) { tr.className = "route"; tr.title = "Second route: its tee boxes play to its own green"; }
    const label = row.route ? "↳ " + row.route : (row.line && routeName(row.line.tags) ? holeLabel(row.line.tags) : row.n);
    tr.innerHTML = `<td>${label}</td><td>${row.par || ""}</td><td>${row.yards || ""}</td>` +
      `<td>${mark(row.line)}</td><td>${set(row.green, row.greenSet)}</td><td>${set(row.tee, row.teeSet)}</td>` +
      `<td>${row.line ? (row.fairwaysSet ? `<span class="set" title="Picked">${row.fairways.length}</span>` : row.fairways.length || "") : ""}</td>`;
    tr.onclick = () => {
      if (row.line) { select(row.line.id); map.fitBounds(L.latLngBounds(row.line.points), { padding: [80, 80], maxZoom: 18 }); }
    };
    body.appendChild(tr);
  }
}

function renderSummary() {
  if (!edit) { $("course-summary").textContent = ""; return; }
  const rows = holeStatus().filter((r) => !r.route);
  const lines = rows.filter((r) => r.line).length;
  const greens = rows.filter((r) => r.green).length;
  const tees = rows.filter((r) => r.tee).length;
  const unnumbered = features().filter((f) => f.inScope && !f.removed && f.tags.golf === "hole" && !holeNumber(f.tags)).length;
  let text = `${lines} hole lines · ${greens} greens · ${tees} tees matched`;
  if (unnumbered) text += ` · ${unnumbered} unnumbered lines (orange) — click one to number it`;
  $("course-summary").textContent = text;
  const changes = edit.added.length + edit.removed.length + Object.keys(edit.tags).length;
  $("dirty").textContent = dirty ? "Unsaved changes" : (changes ? `${changes} saved edit${changes === 1 ? "" : "s"}` : "No edits yet");
  $("save").disabled = !dirty;
}

function renderSelection() {
  const f = features().find((x) => x.id === selected);
  $("selection").hidden = !f;
  if (!f) return;
  const kind = { hole: "Hole line", green: "Green", tee: "Tee", fairway: "Fairway" }[f.tags.golf];
  $("sel-title").textContent = f.tags.golf === "hole" && holeNumber(f.tags) ? `${kind} ${holeLabel(f.tags)}` : kind;
  $("sel-source").textContent = f.source === "yours" ? "Added by you" :
    `OpenStreetMap way ${f.id}${f.inScope ? "" : " · belongs to a neighbouring course"}${f.removed ? " · removed" : ""}`;
  const isHole = f.tags.golf === "hole";
  $("sel-hole-fields").hidden = !isHole || f.removed;
  $("sel-reverse").hidden = !isHole || f.removed;
  $("sel-ref").value = holeLabel(f.tags);
  $("sel-par").value = f.tags.par || "";
  $("sel-assign").hidden = !isHole || f.removed;
  if (isHole && !f.removed) {
    const p = partsFor(f);
    const describe = (shape, isSet, lost) => shape ? (isSet ? "Picked" : "Nearest") + (shape.f.source === "yours" ? " (yours)" : "")
      : lost ? "Taken by a closer hole" : "None";
    $("as-green").textContent = describe(p.green, p.greenSet, p.lostGreen);
    $("as-tee").textContent = describe(p.tee, p.teeSet);
    $("as-fairway").textContent = p.fairways.length ? `${p.fairways.length} ${p.fairwaysSet ? "picked" : "along the line"}` : (p.fairwaysSet ? "None (picked)" : "None");
    document.querySelectorAll("[data-auto]").forEach((b) => (b.disabled = !assignedIds(f, b.dataset.auto)));
  }
  $("pick-bar").hidden = !picking;
  if (picking) {
    $("pick-hint").textContent = picking.kind === "fairway"
      ? "Click fairways to add (blue) or remove (white) them for this hole."
      : `Click the ${picking.kind} (blue) for this hole.`;
  }
  $("sel-area-fields").hidden = isHole || f.removed;
  $("sel-kind").value = f.tags.golf;
  $("sel-match").textContent = isHole ? "" : matchText(f);
  $("sel-drag").hidden = !!f.removed || !!picking;
  $("sel-delete").hidden = !!f.removed;
  $("sel-restore").hidden = !f.removed;
}

/** Which hole the app would give this green or tee to. Matching is by
 *  distance: a green goes to the hole line ending within 180 m of it, a
 *  tee to the line starting within 150 m. */
function matchText(f) {
  const kind = f.tags.golf;
  if (kind === "fairway") {
    const holes = holeStatus().filter((r) => r.fairways?.some((s) => s.f.id === f.id)).map((r) => r.route || r.n);
    return (holes.length ? `Part of hole ${holes.join(", ")}.` : "Not part of any hole.") +
      " To change that, select the hole and pick its fairways. If this is really a green or tee, change it above.";
  }
  const status = holeStatus();
  const rows = status.filter((r) => r[kind]?.f.id === f.id).map((r) => r.route || r.n);
  const picked = status.filter((r) => r[kind]?.f.id === f.id && r[kind + "Set"]).map((r) => r.route || r.n);
  if (picked.length) return `Picked as the ${kind} of hole ${picked.join(", ")}.`;
  if (!f.inScope) return "Belongs to a neighbouring course. Select a hole and pick this to use it anyway.";
  const lost = status.filter((r) => r.lostGreen?.f.id === f.id).map((r) => r.route || r.n);
  const also = lost.length ? ` Hole ${lost.join(", ")} also ends near it but is farther away, so has no green.` : "";
  if (rows.length) return `Used as the ${kind} of hole ${rows.join(", ")}.${also}`;
  return kind === "green"
    ? "Not matched to a hole: no hole line ends within 180 m of it, or another green is closer. Draw or fix that hole's line so it ends on this green."
    : "Not matched to a hole: no hole line starts within 150 m of it, or another tee is closer.";
}

function select(id) {
  if (picking && id !== picking.hole) picking = null;
  selected = id;
  const split = id != null && courseRoutings();
  if (split && split.of.has(id)) routing = split.of.get(id);
  render();
}

// MARK: Editing

function changed() {
  dirty = true;
  edit.updated = new Date().toISOString();
  render();
}

function setTags(id, tags) {
  if (id < 0) {
    const a = edit.added.find((x) => x.id === id);
    for (const [k, v] of Object.entries(tags)) { if (v === "") delete a.tags[k]; else a.tags[k] = v; }
  } else {
    const change = edit.tags[String(id)] || {};
    const original = osm.get(id).tags;
    for (const [k, v] of Object.entries(tags)) {
      if ((original[k] || "") === v) delete change[k]; else change[k] = v;
    }
    if (Object.keys(change).length) edit.tags[String(id)] = change; else delete edit.tags[String(id)];
  }
  changed();
}

$("sel-ref").addEventListener("change", (e) => {
  const raw = e.target.value.trim();
  const m = raw.match(/^(\d{1,2})\s*(left|right|l|r|a|b)?$/i);
  if (raw && !m) {
    setStatus("A hole is a number, or for a hole played two ways, 6 Left and 6 Right.");
    e.target.value = holeLabel(features().find((f) => f.id === selected).tags);
    return;
  }
  let value = "";
  if (m) {
    const word = (m[2] || "").toLowerCase();
    value = m[1] + ({ l: " Left", left: " Left", r: " Right", right: " Right", a: "A", b: "B" }[word] || "");
  }
  const line = features().find((f) => f.id === selected);
  setTags(selected, { ref: refInRouting(value, line.tags) });
});
$("routing").addEventListener("change", (e) => {
  routing = e.target.value;
  const f = features().find((x) => x.id === selected);
  if (f && f.tags.golf === "hole" && courseRoutings()?.of.get(f.id) !== routing) selected = null;
  picking = null;
  render();
});
$("sel-par").addEventListener("change", (e) => setTags(selected, { par: e.target.value }));
$("sel-kind").addEventListener("change", (e) => setTags(selected, { golf: e.target.value }));

// MARK: A hole's green, tee and fairways

document.querySelectorAll("[data-pick]").forEach((b) => (b.onclick = () => {
  setTool("select");
  picking = { kind: b.dataset.pick, hole: selected };
  render();
}));
document.querySelectorAll("[data-auto]").forEach((b) => (b.onclick = () => {
  picking = null;
  setTags(selected, { [ASSIGN[b.dataset.auto]]: "" });
}));
$("pick-done").onclick = () => { picking = null; render(); };

function pickFeature(f) {
  const { kind, hole } = picking;
  if (f.tags.golf !== kind || f.removed) return setStatus(`That's not a ${kind}. Click a blue one, or Done.`);
  const line = features().find((x) => x.id === hole);
  if (kind === "fairway") {
    // Start from what the hole uses now, so picking adds to it.
    const current = assignedIds(line, "fairway") ?? partsFor(line).fairways.map((s) => s.f.id);
    const next = current.includes(f.id) ? current.filter((id) => id !== f.id) : current.concat(f.id);
    setTags(hole, { [ASSIGN.fairway]: next.join(";") || ";" });
  } else {
    picking = null;
    setTags(hole, { [ASSIGN[kind]]: String(f.id) });
    setStatus(`Hole ${holeNumber(line.tags) || ""} now uses that ${kind}.`);
  }
}
// OpenStreetMap lines sometimes run green to tee. Edits can't change an OSM
// way's geometry, so a reversed OSM line is removed and replaced by a copy.
$("sel-reverse").onclick = () => {
  const f = features().find((x) => x.id === selected);
  if (!f) return;
  if (f.id < 0) {
    const a = edit.added.find((x) => x.id === f.id);
    a.geometry.reverse();
  } else {
    if (!edit.removed.includes(f.id)) edit.removed.push(f.id);
    const id = nextId();
    edit.added.push({
      id, tags: { ...f.tags, source_way: String(f.id) },
      geometry: f.points.slice().reverse().map(([lat, lon]) => ({ lat: +lat.toFixed(7), lon: +lon.toFixed(7) })),
    });
    selected = id;
  }
  changed();
  setStatus("Reversed. The number now sits at the tee end.");
};
$("sel-delete").onclick = () => {
  if (selected < 0) { edit.added = edit.added.filter((a) => a.id !== selected); selected = null; }
  else if (!edit.removed.includes(selected)) edit.removed.push(selected);
  changed();
};
$("sel-restore").onclick = () => {
  edit.removed = edit.removed.filter((id) => id !== selected);
  // Restoring a feature you reversed or moved drops your copy.
  for (const a of edit.added.filter((x) => x.tags.source_way === String(selected))) repoint(String(a.id), String(selected));
  edit.added = edit.added.filter((a) => a.tags.source_way !== String(selected));
  changed();
};

// MARK: Moving points

const handleIcon = L.divIcon({ className: "vertex", iconSize: [12, 12] });
const midIcon = L.divIcon({ className: "vertex mid", iconSize: [10, 10] });

/** The points a shape is drawn from, without a closed ring's repeated last point. */
function ownPoints(f) {
  const pts = f.points.map((p) => p.slice());
  const closed = f.tags.golf !== "hole" && pts.length > 3 && distance(pts[0], pts[pts.length - 1]) < 0.01;
  return closed ? pts.slice(0, -1) : pts;
}

/** Draggable points on the selected feature: drag one to move it, drag a small
 *  midpoint to add one, double-click one to delete it. */
function addHandles(f, shape) {
  const pts = ownPoints(f);
  const ring = f.tags.golf !== "hole";
  const min = ring ? 3 : 2;
  const live = () => shape.setLatLngs(pts);
  pts.forEach((p, i) => {
    const m = L.marker(p, { icon: handleIcon, draggable: true, zIndexOffset: 1000, title: "Drag to move · double-click to delete" });
    m.on("drag", (e) => { pts[i] = [e.latlng.lat, e.latlng.lng]; live(); });
    m.on("dragend", () => setPoints(f, pts, "Point moved."));
    m.on("dblclick", (e) => {
      L.DomEvent.stop(e);
      if (pts.length <= min) return setStatus(`A ${ring ? "shape" : "line"} needs at least ${min} points. Remove it instead.`);
      pts.splice(i, 1);
      setPoints(f, pts, "Point deleted.");
    });
    m.addTo(featureLayer);
  });
  const segments = ring ? pts.length : pts.length - 1;
  for (let i = 0; i < segments; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const m = L.marker([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], { icon: midIcon, draggable: true, zIndexOffset: 900, title: "Drag to add a point" });
    let added = false;
    m.on("drag", (e) => {
      if (!added) { pts.splice(i + 1, 0, null); added = true; }
      pts[i + 1] = [e.latlng.lat, e.latlng.lng];
      live();
    });
    m.on("dragend", () => added && setPoints(f, pts, "Point added."));
    m.addTo(featureLayer);
  }
}

/** Stores new points for a feature. Edits can't change an OpenStreetMap way's
 *  geometry, so the first change to one removes it and adds your copy in its
 *  place (as Reverse does), and holes that picked it pick the copy. */
function setPoints(f, pts, message) {
  const geometry = pts.map(([lat, lon]) => ({ lat: +lat.toFixed(7), lon: +lon.toFixed(7) }));
  if (f.tags.golf !== "hole") geometry.push({ ...geometry[0] });
  if (f.id < 0) {
    edit.added.find((x) => x.id === f.id).geometry = geometry;
  } else {
    if (!edit.removed.includes(f.id)) edit.removed.push(f.id);
    const id = nextId();
    edit.added.push({ id, tags: { ...f.tags, source_way: String(f.id) }, geometry });
    repoint(String(f.id), String(id));
    selected = id;
  }
  changed();
  setStatus(message + " Double-click a point to delete it; Restore on the original undoes all moves.");
}

/** Points hole lines' picked green, tee or fairway ids at another id. */
function repoint(from, to) {
  for (const f of features()) {
    if (f.tags.golf !== "hole") continue;
    const tags = {};
    for (const key of Object.values(ASSIGN)) {
      const ids = (f.tags[key] || "").split(";");
      if (ids.includes(from)) tags[key] = ids.map((x) => (x === from ? to : x)).join(";");
    }
    if (!Object.keys(tags).length) continue;
    if (f.id < 0) Object.assign(edit.added.find((x) => x.id === f.id).tags, tags);
    else {
      const change = edit.tags[String(f.id)] || {};
      edit.tags[String(f.id)] = Object.assign(change, tags);
    }
  }
}

function nextId() {
  return Math.min(0, ...edit.added.map((a) => a.id)) - 1;
}

function lowestMissingHole() {
  const rows = holeStatus().filter((r) => !r.route);
  return (rows.find((r) => !r.line) || { n: rows.length + 1 }).n;
}

// MARK: Drawing

const HINTS = {
  hole: "Click the tee, any dogleg points, then the middle of the green. Double-click or Finish to end.",
  green: "Click around the green's edge, or click once in the middle for a quick round green. Then Finish.",
  tee: "Click around the tee box, or click once for a quick tee. Then Finish.",
};

function setTool(name) {
  // Drawing a green or tee with a hole selected assigns it to that hole.
  const hole = features().find((f) => f.id === selected && f.tags.golf === "hole" && !f.removed);
  drawFor = (name === "green" || name === "tee") && hole ? hole.id : null;
  if (picking) { picking = null; if (course) render(); }
  tool = name;
  drawing = [];
  drawLayer.clearLayers();
  document.querySelectorAll(".tool").forEach((b) => b.classList.toggle("active", b.dataset.tool === name));
  $("draw-bar").hidden = name === "select";
  const forHole = drawFor !== null && features().find((f) => f.id === drawFor);
  $("draw-hint").textContent = (HINTS[name] || "") + (forHole && name !== "select" ? ` It becomes hole ${holeNumber(forHole.tags) || "?"}'s ${name}.` : "");
  map.getContainer().style.cursor = name === "select" ? "" : "crosshair";
  if (name === "select") map.doubleClickZoom.enable(); else map.doubleClickZoom.disable();
}

document.querySelectorAll(".tool").forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));

map.on("click", (e) => {
  if (picking) return;
  if (tool === "select") { if (selected !== null) select(null); return; }
  if (!edit) return;
  drawing.push([e.latlng.lat, e.latlng.lng]);
  redrawSketch();
});
map.on("dblclick", (e) => {
  if (tool === "select") return;
  L.DomEvent.stop(e);
  finishDrawing();
});

function redrawSketch() {
  drawLayer.clearLayers();
  const style = { ...STYLE[tool], dashArray: "4 4" };
  if (drawing.length > 1) (tool === "hole" ? L.polyline(drawing, style) : L.polygon(drawing, style)).addTo(drawLayer);
  for (const p of drawing) L.circleMarker(p, { radius: 4, color: "#fff", weight: 2, fillOpacity: 1 }).addTo(drawLayer);
}

function finishDrawing() {
  // A double-click also lands two clicks on the same spot; drop repeats.
  const pts = drawing.filter((p, i) => i === 0 || distance(p, drawing[i - 1]) > 0.5);
  let geometry = null, tags = { golf: tool };
  if (tool === "hole") {
    if (pts.length < 2) return setStatus("A hole line needs at least the tee and the green.");
    geometry = pts;
    tags = { golf: "hole", ref: refInRouting(String(lowestMissingHole()), {}) };
  } else if (pts.length === 1) {
    geometry = circle(pts[0], tool === "green" ? 13 : 6);
  } else if (pts.length >= 3) {
    geometry = pts.concat([pts[0]]);
  } else {
    return setStatus("Click at least three points, or just one for a quick shape.");
  }
  const id = nextId();
  edit.added.push({ id, tags, geometry: geometry.map(([lat, lon]) => ({ lat: +lat.toFixed(7), lon: +lon.toFixed(7) })) });
  const kept = tool, hole = drawFor;
  setTool("select");
  if (hole !== null && (kept === "green" || kept === "tee")) {
    // Stay on the hole, so its tee can be drawn next.
    selected = hole;
    setTags(hole, { [ASSIGN[kept]]: String(id) });
    const line = features().find((f) => f.id === hole);
    setStatus(`Added as hole ${holeNumber(line.tags) || "?"}'s ${kept}.`);
    return;
  }
  selected = id;
  changed();
  if (kept === "hole") setStatus("Hole added. Check its number and par on the left.");
}

$("draw-finish").onclick = finishDrawing;
$("draw-cancel").onclick = () => setTool("select");

document.addEventListener("keydown", (e) => {
  if (e.target.matches("input, select, textarea")) return;
  if (e.key === "Escape") { if (picking) { picking = null; render(); } else setTool("select"); }
  else if (e.key === "Enter" && tool !== "select") finishDrawing();
  else if (e.key === "Backspace" && drawing.length) { drawing.pop(); redrawSketch(); e.preventDefault(); }
  else if ((e.key === "Delete" || e.key === "Backspace") && selected !== null && tool === "select") $("sel-delete").click();
  else if (!e.metaKey && !e.ctrlKey) {
    const key = { s: "select", h: "hole", g: "green", t: "tee" }[e.key.toLowerCase()];
    if (key && course) setTool(key);
  }
});

// MARK: Saving

function setStatus(text) { $("status").textContent = text; }

function editJSON() {
  return JSON.stringify(edit, null, 1) + "\n";
}

$("download").onclick = () => {
  const blob = new Blob([editJSON()], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${course.id}.json`;
  a.click();
  setStatus(`Downloaded. To publish by hand, add it to edits/${course.type}/ in ${REPO}.`);
};

$("save").onclick = async () => {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) { openSettings(); return; }
  $("save").disabled = true;
  setStatus("Saving…");
  const path = `edits/${course.type}/${course.id}.json`;
  const bytes = new TextEncoder().encode(editJSON());
  let binary = "";
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  const body = { message: `Edit ${course.name}`, content: btoa(binary), branch: BRANCH };
  if (editSha) body.sha = editSha;
  try {
    const response = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) {
      const why = response.status === 409 || response.status === 422
        ? "the saved copy changed elsewhere; reload the course and redo the change"
        : response.status === 401 || response.status === 403 ? "GitHub refused the token (check it in Settings)" : result.message;
      throw new Error(why);
    }
    editSha = result.content.sha;
    dirty = false;
    renderSummary();
    $("status").innerHTML = `Saved. The app gets it in a few minutes, once the ` +
      `<a href="https://github.com/${REPO}/actions" target="_blank" rel="noopener">build</a> finishes.`;
  } catch (error) {
    $("save").disabled = false;
    setStatus(`Not saved: ${error.message}.`);
  }
};

window.addEventListener("beforeunload", (e) => { if (dirty) { e.preventDefault(); e.returnValue = ""; } });

// MARK: Settings

function openSettings() {
  $("repo-name").textContent = REPO;
  $("token").value = localStorage.getItem(TOKEN_KEY) || "";
  $("settings").showModal();
}
$("settings-button").onclick = openSettings;
$("settings").addEventListener("close", () => {
  if ($("settings").returnValue !== "save") return;
  const value = $("token").value.trim();
  if (value) localStorage.setItem(TOKEN_KEY, value); else localStorage.removeItem(TOKEN_KEY);
  setStatus(value ? "Token saved in this browser." : "Signed out.");
});

// MARK: Navigation

$("search").addEventListener("input", showResults);
$("close-course").onclick = () => {
  if (dirty && !confirm("Discard unsaved changes?")) return;
  dirty = false; course = null; edit = null; osm = new Map(); selected = null;
  if (outlineLayer) outlineLayer.remove();
  setTool("select");
  featureLayer.clearLayers();
  $("course").hidden = true; $("save-bar").hidden = true; $("picker").hidden = false;
  $("search").focus();
};

loadIndex();
