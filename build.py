#!/usr/bin/env python3
"""Builds Fairway's hosted course data from OpenStreetMap (issue #4).

For each region in regions.json, one Overpass query fetches every golf course
outline and every hole, green, tee and fairway. Each course then gets its own
file holding exactly the elements the app's own Overpass query would have
kept for it (same scoping rules as OSMImporter.importCourse), in the same
Overpass JSON shape, so the app builds the course with its existing code.

Output (default ./site):
  index.json                  every course: type, id, name, lat, lon, holes,
                              city, state, zip (holes = distinct numbered holes
                              the app can use; the place from the course's
                              OSM address, else the nearest GeoNames postal code),
                              rev (changes whenever the course's file does, so
                              the app can update courses it already saved)
  courses/<type>/<id>.json    one course's elements, only for courses with holes
  LICENSE.txt                 ODbL notice
  editor/, edits/             the web editor and the edits it saved (copied as is)

Edits (edits/<type>/<id>.json, written by the editor) are applied on top of
OpenStreetMap: tag changes such as hole numbers, removed features and added
holes, greens and tees.

Raw Overpass results are kept per region in --raw (default ./raw), with the
time each was fetched. A region is only queried again once its copy is older
than --max-age days (default 7), so a build after an edit, or a rerun after a
failure, reuses what it already has.

Usage:
  python3 build.py                     all regions, fresh from Overpass
  python3 build.py HK DO               only these region ids (for testing)
  python3 build.py --max-age 0         refetch every region
  python3 build.py --max-age 9999      only fetch regions never fetched
  python3 build.py --cached-only       no Overpass at all; skip uncached regions
  python3 build.py --out /tmp/site HK

Data © OpenStreetMap contributors, available under the Open Database License.
"""

import argparse
import array
import csv
import gzip
import hashlib
import io
import zipfile
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import time
from datetime import datetime, timezone

# Public Overpass servers, tried in turn. Some refuse busy cloud IPs (such
# as GitHub Actions), so a refusal moves on to the next one.
OVERPASS = os.environ.get("OVERPASS_URLS", " ".join([
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter",
])).split()
USER_AGENT = "FairwayCourseData/1.0 (+https://github.com/fairwaygolfgps)"
FEATURES = ("hole", "green", "tee", "fairway")

# Same thresholds as OSMImporter.
BOUNDARY_MARGIN_M = 100      # features this close to the outline belong to the course
FALLBACK_RADIUS_M = 2500     # no usable outline: keep features this close to the centre
STITCH_JOIN_M = 15
STITCH_CLOSE_M = 25

GRID = 0.05                  # spatial index cell, degrees


# Where a course is, for the editor's course list: GeoNames postal codes
# (CC BY 4.0) for the countries that have them. Others show the country.
POSTAL_COUNTRIES = ("US", "PR", "VI", "DO", "HT", "AI", "BM", "GP", "MQ", "TC", "MX")
ZIP_AREAS = {"US", "PR", "VI"}     # covered by the Census zip areas
PLACE_MAX_M = 30000
# US zip areas (Census ZCTAs, public domain): a course gets the zip whose area
# holds it, which the nearest postal code's centre often isn't.
ZCTA_URL = "https://www2.census.gov/geo/tiger/GENZ2020/shp/cb_2020_us_zcta520_500k.zip"


# MARK: Geometry (ported from OSMImporter.swift)

def distance(a, b):
    """Metres between (lat, lon) points (haversine)."""
    lat1, lon1 = math.radians(a[0]), math.radians(a[1])
    lat2, lon2 = math.radians(b[0]), math.radians(b[1])
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 6_371_000 * math.asin(min(1, math.sqrt(h)))


def stitch(polylines):
    remaining = [p for p in polylines if len(p) >= 2]
    rings = []
    while remaining:
        ring = list(remaining.pop(0))
        extended = True
        while extended:
            extended = False
            if len(ring) > 2 and distance(ring[0], ring[-1]) < STITCH_JOIN_M:
                break
            for i, line in enumerate(remaining):
                if distance(ring[-1], line[0]) < STITCH_JOIN_M:
                    ring.extend(line[1:])
                elif distance(ring[-1], line[-1]) < STITCH_JOIN_M:
                    ring.extend(list(reversed(line))[1:])
                elif distance(ring[0], line[-1]) < STITCH_JOIN_M:
                    ring[0:0] = line[:-1]
                elif distance(ring[0], line[0]) < STITCH_JOIN_M:
                    ring[0:0] = list(reversed(line))[:-1]
                else:
                    continue
                remaining.pop(i)
                extended = True
                break
        if len(ring) >= 4 and distance(ring[0], ring[-1]) < STITCH_CLOSE_M:
            rings.append(ring)
    return rings


def points_of(geometry):
    return [(p["lat"], p["lon"]) for p in geometry or []]


def boundary_rings(outline):
    polylines = []
    if outline["type"] == "way":
        pts = points_of(outline.get("geometry"))
        if len(pts) >= 4 and distance(pts[0], pts[-1]) < 15:
            polylines.append(pts)
    elif outline["type"] == "relation":
        for m in outline.get("members", []):
            if m.get("type") == "way" and m.get("role") in (None, "", "outer"):
                pts = points_of(m.get("geometry"))
                if len(pts) >= 2:
                    polylines.append(pts)
    return stitch(polylines)


def inside(point, ring):
    if len(ring) < 3:
        return False
    result = False
    j = len(ring) - 1
    for i in range(len(ring)):
        a, b = ring[i], ring[j]
        if (a[0] > point[0]) != (b[0] > point[0]):
            crossing = (b[1] - a[1]) * (point[0] - a[0]) / (b[0] - a[0]) + a[1]
            if point[1] < crossing:
                result = not result
        j = i
    return result


def distance_to_ring(point, ring):
    if len(ring) < 2:
        return math.inf
    lat_scale = 111_320.0
    lon_scale = 111_320.0 * math.cos(math.radians(point[0]))
    best = math.inf
    for i in range(len(ring)):
        a, b = ring[i], ring[(i + 1) % len(ring)]
        px, py = (point[1] - a[1]) * lon_scale, (point[0] - a[0]) * lat_scale
        bx, by = (b[1] - a[1]) * lon_scale, (b[0] - a[0]) * lat_scale
        length2 = bx * bx + by * by
        t = 0 if length2 == 0 else max(0, min(1, (px * bx + py * by) / length2))
        dx, dy = px - t * bx, py - t * by
        best = min(best, math.hypot(dx, dy))
    return best


def within(point, ring, limit):
    """distance_to_ring(point, ring) <= limit, stopping at the first close edge."""
    if len(ring) < 2:
        return False
    lat_scale = 111_320.0
    lon_scale = 111_320.0 * math.cos(math.radians(point[0]))
    limit2 = limit * limit
    for i in range(len(ring)):
        a, b = ring[i], ring[(i + 1) % len(ring)]
        px, py = (point[1] - a[1]) * lon_scale, (point[0] - a[0]) * lat_scale
        bx, by = (b[1] - a[1]) * lon_scale, (b[0] - a[0]) * lat_scale
        length2 = bx * bx + by * by
        t = 0 if length2 == 0 else max(0, min(1, (px * bx + py * by) / length2))
        dx, dy = px - t * bx, py - t * by
        if dx * dx + dy * dy <= limit2:
            return True
    return False


def hole_number(tags):
    """Same as OSMImporter.holeNumber: digits of ref, else of name; 0 if none."""
    for key in ("ref", "name"):
        digits = "".join(ch for ch in tags.get(key, "") if ch.isdigit())
        if digits:
            return int(digits)
    return 0


def bbox(points):
    lats = [p[0] for p in points]
    lons = [p[1] for p in points]
    return min(lats), min(lons), max(lats), max(lons)


def course_center(outline):
    """Bounding-box centre, which is what Overpass `out center` gives the app."""
    if outline["type"] == "node":
        return outline["lat"], outline["lon"]
    if "bounds" in outline:
        b = outline["bounds"]
        return (b["minlat"] + b["maxlat"]) / 2, (b["minlon"] + b["maxlon"]) / 2
    pts = points_of(outline.get("geometry"))
    for m in outline.get("members", []):
        pts += points_of(m.get("geometry"))
    if not pts:
        return None
    s, w, n, e = bbox(pts)
    return (s + n) / 2, (w + e) / 2


# MARK: Overpass

def overpass(region):
    area = region["area"]
    query = f"""[out:json][timeout:600];
{area}->.a;
nwr["leisure"="golf_course"](area.a);
out geom;
way["golf"~"^({'|'.join(FEATURES)})$"](area.a);
out geom;"""
    for attempt in range(8):
        server = OVERPASS[attempt % len(OVERPASS)]
        host = server.split("/")[2]
        result = subprocess.run(
            ["curl", "-sS", "--max-time", "700", "-A", USER_AGENT,
             "-w", "\n%{http_code}", "--data-urlencode", "data@-", server],
            input=query.encode(), capture_output=True)
        body, _, status = result.stdout.rpartition(b"\n")
        body = body.lstrip()
        if result.returncode == 0 and status == b"200" and body[:1] == b"{":
            data = json.loads(body)
            if data.get("remark") and not data.get("elements"):
                reason = f"remark: {data['remark'][:120]}"
            else:
                return data["elements"]
        else:
            snippet = (result.stderr or body[:160]).decode(errors="replace").strip().replace("\n", " ")
            reason = f"HTTP {status.decode() or '-'} {snippet[:160]}"
        wait = 20 if (attempt + 1) % len(OVERPASS) else 120
        print(f"   {region['id']}: {host} failed ({reason}); next try in {wait}s", file=sys.stderr)
        time.sleep(wait)
    raise RuntimeError(f"Overpass failed for {region['id']}")


def fetched_times(raw_dir):
    """region id -> when its raw data was fetched (raw/fetched.json)."""
    try:
        with open(os.path.join(raw_dir, "fetched.json")) as fh:
            return {k: datetime.fromisoformat(v) for k, v in json.load(fh).items()}
    except (OSError, ValueError):
        return {}


def mark_fetched(raw_dir, region_id, when):
    times = fetched_times(raw_dir)
    times[region_id] = when
    with open(os.path.join(raw_dir, "fetched.json"), "w") as fh:
        json.dump({k: v.isoformat() for k, v in sorted(times.items())}, fh, indent=1)


def load_region(region, raw_dir, max_age_days, cached_only=False):
    """A region's elements: from raw/ while younger than max_age_days, else
    fresh from Overpass (saved to raw/). Returns (elements, fetched_now).
    With cached_only, any cached copy is used and a region never fetched is
    skipped (None)."""
    path = os.path.join(raw_dir, f"{region['id']}.json.gz")
    fetched = fetched_times(raw_dir).get(region["id"])
    if os.path.exists(path) and fetched is not None:
        age = datetime.now(timezone.utc) - fetched
        if cached_only or age.total_seconds() < max_age_days * 86400:
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                return json.load(fh), False
    if cached_only:
        return None, False
    elements = overpass(region)
    os.makedirs(raw_dir, exist_ok=True)
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        json.dump(elements, fh, separators=(",", ":"))
    mark_fetched(raw_dir, region["id"], datetime.now(timezone.utc))
    return elements, True


# MARK: Edits

def load_edits(edits_dir):
    """(type, id) -> edit document, from edits/<type>/<id>.json."""
    edits = {}
    if not edits_dir or not os.path.isdir(edits_dir):
        return edits
    for kind in os.listdir(edits_dir):
        folder = os.path.join(edits_dir, kind)
        if not os.path.isdir(folder):
            continue
        for name in os.listdir(folder):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(folder, name)) as fh:
                    doc = json.load(fh)
                edits[(kind, int(name[:-5]))] = doc
            except (ValueError, OSError) as error:
                print(f"   Skipping bad edit file {kind}/{name}: {error}", file=sys.stderr)
    return edits


def apply_edits(kept, edit):
    """Features after an edit: tag changes, removals, then additions."""
    removed = set(edit.get("removed", []))
    tag_changes = edit.get("tags", {})
    # A reversed hole line replaces its OSM way in place, so it keeps the
    # original's precedence when two lines share a number (the app takes the
    # first).
    replacements = {}
    for added in edit.get("added", []):
        source = (added.get("tags") or {}).get("source_way")
        if source:
            replacements.setdefault(source, []).append(added)
    placed = set()
    result = []
    for f in kept:
        if f["id"] in removed:
            for added in replacements.get(str(f["id"]), []):
                result.extend(added_feature(added))
                placed.add(id(added))
            continue
        change = tag_changes.get(str(f["id"]))
        if change:
            tags = dict(f["tags"])
            for key, value in change.items():
                if value in (None, ""):
                    tags.pop(key, None)
                else:
                    tags[key] = str(value)
            f = {**f, "tags": tags}
        result.append(f)
    for added in edit.get("added", []):
        if id(added) not in placed:
            result.extend(added_feature(added))
    return result


ASSIGN_KEYS = ("fairwaygps:green", "fairwaygps:tee", "fairwaygps:fairways")


def assigned_outside(kept, features):
    """Greens, tees and fairways the editor assigned to a hole that lie
    outside the course's scope, so the app still finds them."""
    have = {f["id"] for f in kept}
    wanted = []
    for f in kept:
        if f["tags"].get("golf") != "hole":
            continue
        for key in ASSIGN_KEYS:
            for part in f["tags"].get(key, "").split(";"):
                part = part.strip()
                if part.lstrip("-").isdigit() and int(part) not in have and int(part) in features:
                    have.add(int(part))
                    wanted.append(features[int(part)])
    return wanted


def added_feature(added):
    """An editor-drawn feature as an Overpass element ([] if unusable)."""
    geometry = added.get("geometry") or []
    tags = added.get("tags") or {}
    if len(geometry) < 2 or tags.get("golf") not in FEATURES:
        return []
    return [{"type": "way", "id": int(added["id"]), "tags": tags,
             "geometry": [{"lat": p["lat"], "lon": p["lon"]} for p in geometry]}]


# MARK: Splitting into courses

def pack(geometry):
    """[{lat, lon}, ...] as deltas in 1e-7 degrees, OpenStreetMap's own precision: [lat0, lon0, dlat1, dlon1, ...],
    about a quarter of the size, nothing rounded. OSMImporter and the editor unpack it."""
    out = []
    lat = lon = 0
    for p in geometry or []:
        if not p:
            continue
        a, b = round(p["lat"] * 1e7), round(p["lon"] * 1e7)
        out += [a - lat, b - lon]
        lat, lon = a, b
    return out


def slim(element):
    """Keeps only what the app reads, with geometry packed."""
    out = {"type": element["type"], "id": element["id"]}
    for key in ("lat", "lon", "tags"):
        if key in element:
            out[key] = element[key]
    if element.get("geometry"):
        out["g"] = pack(element["geometry"])
    if "members" in element:
        out["members"] = []
        for m in element["members"]:
            member = {k: m[k] for k in ("type", "ref", "role") if k in m}
            if m.get("geometry"):
                member["g"] = pack(m["geometry"])
            out["members"].append(member)
    return out




class FeatureIndex:
    def __init__(self, features):
        self.cells = {}
        for f in features:
            pts = points_of(f.get("geometry"))
            if not pts:
                continue
            f["_pts"] = pts
            s, w, n, e = bbox(pts)
            for cy in range(math.floor(s / GRID), math.floor(n / GRID) + 1):
                for cx in range(math.floor(w / GRID), math.floor(e / GRID) + 1):
                    self.cells.setdefault((cy, cx), []).append(f)

    def near(self, s, w, n, e):
        seen = {}
        for cy in range(math.floor(s / GRID), math.floor(n / GRID) + 1):
            for cx in range(math.floor(w / GRID), math.floor(e / GRID) + 1):
                for f in self.cells.get((cy, cx), []):
                    seen[f["id"]] = f
        return list(seen.values())


def expand(s, w, n, e, metres):
    dlat = metres / 111_320.0
    dlon = metres / (111_320.0 * max(0.2, math.cos(math.radians((s + n) / 2))))
    return s - dlat, w - dlon, n + dlat, e + dlon


def scope(outline, center, index):
    """Elements the app would keep for this course (OSMImporter.importCourse)."""
    rings = boundary_rings(outline)
    if rings:
        all_pts = [p for r in rings for p in r]
        candidates = index.near(*expand(*bbox(all_pts), BOUNDARY_MARGIN_M + 50))
        # A point outside a ring's box grown by the margin can be neither
        # inside it nor within the margin, so most neighbours are ruled out
        # without the full test. Same result, far faster on big regions.
        boxes = [(r, expand(*bbox(r), BOUNDARY_MARGIN_M + 20)) for r in rings]

        def near_ring(p):
            return any(box[0] <= p[0] <= box[2] and box[1] <= p[1] <= box[3]
                       and (inside(p, r) or within(p, r, BOUNDARY_MARGIN_M))
                       for r, box in boxes)

        kept = [f for f in candidates if any(near_ring(p) for p in f["_pts"])]
        if any(f["tags"].get("golf") == "hole" for f in kept):
            return kept
    # No usable outline, or no holes inside it: the app falls back to distance.
    candidates = index.near(*expand(center[0], center[1], center[0], center[1], FALLBACK_RADIUS_M))
    return [f for f in candidates if any(distance(center, p) <= FALLBACK_RADIUS_M for p in f["_pts"])]


# MARK: Places

def download(url, path):
    """Fetches url to path once; False if it can't."""
    if os.path.exists(path):
        return True
    result = subprocess.run(["curl", "-sSfL", "--max-time", "600", "-A", USER_AGENT,
                             "-o", path + ".part", url])
    if result.returncode != 0:
        print(f"   {url}: download failed", file=sys.stderr)
        return False
    os.replace(path + ".part", path)
    return True


class ZipAreas:
    """Which Census ZCTA polygon holds a point. Reads the shapefile itself:
    record boxes up front, a record's points only when a box matches."""

    def __init__(self, folder):
        self.boxes = []      # (offset, minlon, minlat, maxlon, maxlat)
        self.codes = []
        self.cells = {}
        self.big = []
        zipped = os.path.join(folder, "zcta.zip")
        shp, dbf = os.path.join(folder, "zcta.shp"), os.path.join(folder, "zcta.dbf")
        if not (os.path.exists(shp) and os.path.exists(dbf)):
            if not download(ZCTA_URL, zipped):
                return
            try:
                with zipfile.ZipFile(zipped) as z:
                    for name in z.namelist():
                        if name.endswith((".shp", ".dbf")):
                            with z.open(name) as src, open(shp if name.endswith(".shp") else dbf, "wb") as out:
                                shutil.copyfileobj(src, out)
            except (zipfile.BadZipFile, OSError) as error:
                print(f"   ZCTA: {error}", file=sys.stderr)
                return
        self.shp = open(shp, "rb")
        data = self.shp.read()
        pos = 100
        while pos + 8 <= len(data):
            length = struct.unpack(">i", data[pos + 4:pos + 8])[0] * 2
            if struct.unpack("<i", data[pos + 8:pos + 12])[0] == 5:
                self.boxes.append((pos + 8,) + struct.unpack("<4d", data[pos + 12:pos + 44]))
            else:
                self.boxes.append(None)
            pos += 8 + length
        with open(dbf, "rb") as fh:
            head = fh.read(32)
            count, header_len, record_len = struct.unpack("<IHH", head[4:12])
            fields, offset = {}, 1
            while True:
                desc = fh.read(32)
                if not desc or desc[0] == 0x0D:
                    break
                name = desc[:11].split(b"\0")[0].decode()
                fields[name] = (offset, desc[16])
                offset += desc[16]
            fh.seek(header_len)
            start, width = next(v for k, v in fields.items() if k.startswith("ZCTA5"))
            for _ in range(count):
                record = fh.read(record_len)
                self.codes.append(record[start:start + width].decode().strip())
        for i, box in enumerate(self.boxes):
            if not box:
                continue
            x0, y0, x1, y1 = (math.floor(v * 2) for v in box[1:])
            if (x1 - x0 + 1) * (y1 - y0 + 1) > 400:
                self.big.append(i)
                continue
            for cy in range(y0, y1 + 1):
                for cx in range(x0, x1 + 1):
                    self.cells.setdefault((cy, cx), []).append(i)

    def _holds(self, i, lat, lon):
        offset = self.boxes[i][0]
        self.shp.seek(offset + 36)
        parts_n, points_n = struct.unpack("<2i", self.shp.read(8))
        parts = array.array("i", self.shp.read(4 * parts_n))
        xy = array.array("d", self.shp.read(16 * points_n))
        if sys.byteorder != "little":
            parts.byteswap(); xy.byteswap()
        inside = False
        bounds = list(parts) + [points_n]
        for k in range(parts_n):
            a, b = bounds[k], bounds[k + 1]
            for j in range(a, b - 1):
                x1, y1, x2, y2 = xy[2 * j], xy[2 * j + 1], xy[2 * j + 2], xy[2 * j + 3]
                if (y1 > lat) != (y2 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
                    inside = not inside
        return inside

    def code(self, lat, lon):
        for i in self.cells.get((math.floor(lat * 2), math.floor(lon * 2)), []) + self.big:
            _, x0, y0, x1, y1 = self.boxes[i]
            if x0 <= lon <= x1 and y0 <= lat <= y1 and self._holds(i, lat, lon):
                return self.codes[i]
        return None


class Places:
    """A point's town, state and zip: the US zip area holding it, else the
    nearest GeoNames postal code (0.5° grid)."""

    def __init__(self, raw_dir):
        self.cells = {}
        self.town = {}       # US zip -> GeoNames town name
        folder = os.path.join(raw_dir, "places")
        os.makedirs(folder, exist_ok=True)
        self.areas = ZipAreas(folder)
        for country in POSTAL_COUNTRIES:
            path = os.path.join(folder, f"{country}.zip")
            if not download(f"https://download.geonames.org/export/zip/{country}.zip", path):
                continue
            try:
                with zipfile.ZipFile(path) as z, z.open(f"{country}.txt") as fh:
                    for row in csv.reader(io.TextIOWrapper(fh, "utf-8"), delimiter="\t"):
                        if len(row) < 11 or not row[9] or not row[10]:
                            continue
                        if country == "US" and row[4] in ("AA", "AE", "AP"):
                            continue   # military mail codes, placed abroad
                        lat, lon = float(row[9]), float(row[10])
                        state = row[4] if country == "US" else country   # "NY"; "PR"
                        # Mexico's place names are neighbourhoods: use the city,
                        # else the municipality.
                        town = (row[7] or row[5] or row[2]) if country == "MX" else row[2]
                        if country in ZIP_AREAS:
                            self.town.setdefault(row[1], (town, state))
                        zip_code = row[1]
                        key = (math.floor(lat * 2), math.floor(lon * 2))
                        self.cells.setdefault(key, []).append((lat, lon, town, state, zip_code, country))
            except (zipfile.BadZipFile, KeyError, OSError) as error:
                print(f"   GeoNames {country}: {error}", file=sys.stderr)

    def near(self, lat, lon, country):
        """The place for a point in country ("US", "MX"...)."""
        code = self.areas.code(lat, lon) if country in ZIP_AREAS else None
        if code and code in self.town:
            town, state = self.town[code]
            return (lat, lon, town, state, code, country)
        best, best_d = None, PLACE_MAX_M
        cy, cx = math.floor(lat * 2), math.floor(lon * 2)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for p in self.cells.get((cy + dy, cx + dx), ()):
                    if p[5] != country:
                        continue
                    d = distance((lat, lon), (p[0], p[1]))
                    if d < best_d:
                        best, best_d = p, d
        return best


def course_place(tags, center, places, region):
    """[city, state, zip]: the course's own OSM address where it has one,
    else the nearest postal code's place, else just the country."""
    country = "US" if region.startswith("US-") else region.split("-")[0]
    near = places.near(center[0], center[1], country) if places else None
    city = tags.get("addr:city") or (near[2] if near else "")
    # A US course's state is its region's; elsewhere the postal data's, or the country.
    fallback = region[3:] if region.startswith("US-") else (near[3] if near else country)
    state = tags.get("addr:state") or fallback
    zip_code = (tags.get("addr:postcode") or (near[4] if near else "")).split(";")[0].strip()
    return [city, state, zip_code]


def build(regions, out_dir, raw_dir, max_age_days, edits_dir, editor_dir, cached_only=False):
    edits = load_edits(edits_dir)
    courses = {}   # (type, id) -> outline
    course_region = {}   # (type, id) -> region id
    features = {}  # id -> feature way
    for n, region in enumerate(regions, 1):
        t0 = time.time()
        elements, fetched = load_region(region, raw_dir, max_age_days, cached_only)
        if elements is None:
            print(f"[{n}/{len(regions)}] {region['id']}: not cached yet, skipped")
            continue
        added = 0
        for e in elements:
            tags = e.get("tags", {})
            if tags.get("leisure") == "golf_course":
                key = (e["type"], e["id"])
                if key not in courses:
                    courses[key] = e
                    course_region[key] = region["id"]
                    added += 1
            elif e["type"] == "way" and tags.get("golf") in FEATURES:
                features[e["id"]] = e
        source = "fetched" if fetched else "cached"
        print(f"[{n}/{len(regions)}] {region['id']}: +{added} courses ({source}, {time.time() - t0:.0f}s)")
        if fetched and n < len(regions):
            time.sleep(5)  # be gentle with the public server

    index = FeatureIndex(features.values())
    places = Places(raw_dir)
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    entries = []
    written = 0
    edited = 0
    if os.path.isdir(os.path.join(out_dir, "courses")):
        shutil.rmtree(os.path.join(out_dir, "courses"))
    os.makedirs(os.path.join(out_dir, "courses"), exist_ok=True)
    for (kind, osm_id), outline in sorted(courses.items()):
        center = course_center(outline)
        if center is None:
            continue
        name = outline.get("tags", {}).get("name") or "Golf Course"
        raw = scope(outline, center, index)
        kept = raw
        edit = edits.pop((kind, osm_id), None)
        outside = []
        if edit:
            # Assigned features outside the scope join before the edit is
            # applied, so tag changes to them (fairway -> green) apply too.
            outside = assigned_outside(apply_edits(raw, edit), features)
            kept = apply_edits(raw + outside, edit)
            edited += 1
        holes = len({n for f in kept if f["tags"].get("golf") == "hole"
                     for n in [hole_number(f["tags"])] if 1 <= n <= 36})
        place = course_place(outline.get("tags", {}), center, places, course_region[(kind, osm_id)])

        # Every course gets a file: the outline, its OpenStreetMap features as
        # fetched, and the edit. The app applies the edit itself, just as
        # above; the editor opens the file without asking Overpass.
        # (Neighbouring courses' features are left out to keep the site
        # under GitHub Pages' 1 GB; the editor's Reload shows them.)
        elements = {f["id"]: f for f in raw + outside}
        content = {"elements": [slim(outline)] + [slim(f) for f in elements.values()]}
        if edit:
            content["edit"] = edit
        # The course's own content only (not the build time), so it changes
        # only when OpenStreetMap or an edit changes the course.
        rev = hashlib.sha1(json.dumps(content, sort_keys=True, ensure_ascii=False,
                                      separators=(",", ":")).encode()).hexdigest()[:12]
        body = {"version": 2, "generated": generated, "rev": rev, **content}
        folder = os.path.join(out_dir, "courses", kind)
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, f"{osm_id}.json"), "w") as fh:
            json.dump(body, fh, ensure_ascii=False, separators=(",", ":"))
        written += 1
        entries.append([kind, osm_id, name, round(center[0], 6), round(center[1], 6), holes] + place + [rev])

    meta = {
        "version": 1,
        "generated": generated,
        "regions": [r["id"] for r in regions],
        "attribution": "© OpenStreetMap contributors, ODbL; places © GeoNames, CC BY 4.0",
        "fields": ["type", "id", "name", "lat", "lon", "holes", "city", "state", "zip", "rev"],
        "courses": entries,
    }
    with open(os.path.join(out_dir, "index.json"), "w") as fh:
        json.dump(meta, fh, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(out_dir, "LICENSE.txt"), "w") as fh:
        fh.write("Course data © OpenStreetMap contributors.\n"
                 "Available under the Open Database License (ODbL) 1.0: "
                 "https://opendatacommons.org/licenses/odbl/1-0/\n"
                 "Source and corrections: https://www.openstreetmap.org\n"
                 "\nCity, state and zip in index.json: GeoNames (https://www.geonames.org),\n"
                 "CC BY 4.0: https://creativecommons.org/licenses/by/4.0/\n")
    # The editor and the edits it saved are part of the site.
    for folder, name in ((editor_dir, "editor"), (edits_dir, "edits")):
        target = os.path.join(out_dir, name)
        if os.path.isdir(target):
            shutil.rmtree(target)
        if folder and os.path.isdir(folder):
            shutil.copytree(folder, target)

    for kind, osm_id in edits:
        print(f"   Edit for {kind}/{osm_id} matches no course in these regions", file=sys.stderr)
    with_holes = sum(1 for e in entries if e[5] >= 9)
    print(f"Done: {len(entries)} courses in index, {written} course files, "
          f"{with_holes} with 9+ holes, {edited} edited.")


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser()
    parser.add_argument("regions", nargs="*", help="region ids from regions.json (default: all)")
    parser.add_argument("--out", default=os.path.join(here, "site"))
    parser.add_argument("--raw", default=os.path.join(here, "raw"),
                        help="where raw Overpass results are kept per region")
    parser.add_argument("--max-age", type=float, default=7, metavar="DAYS",
                        help="refetch a region only when its raw data is older than this "
                             "(default 7; 0 refetches everything)")
    parser.add_argument("--cached-only", action="store_true",
                        help="never query Overpass: build from raw/ and skip regions not cached "
                             "(used for editor saves)")
    args = parser.parse_args()
    with open(os.path.join(here, "regions.json")) as fh:
        regions = json.load(fh)
    if args.regions:
        wanted = set(args.regions)
        regions = [r for r in regions if r["id"] in wanted]
        missing = wanted - {r["id"] for r in regions}
        if missing:
            sys.exit(f"Unknown regions: {', '.join(sorted(missing))}")
    build(regions, args.out, args.raw, args.max_age,
          os.path.join(here, "edits"), os.path.join(here, "editor"), args.cached_only)


if __name__ == "__main__":
    main()
