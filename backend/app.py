"""FastAPI application: JSON API plus the static front end."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import datetime as dt
import logging
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

import requests
from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import (
    aisstream, animate as animation, composite, config, connectivity, copernicus, gibs,
    fires, gazetteer, mtg, neural,
    ollama, passes, seismic, service, shake, sr4rs, stac, tracker, version, vessels,
    weather,
)
from .changemap import engine as changeengine
from .changemap import export as changeexport
from .changemap import files as changefiles
from .changemap import jobs as changejobs
from .changemap import view as changeview
from .geo import geodesic_area_km2, geometry_bounds, normalise_aoi
from .raster import BandReadError, scenes_are_safe

log = logging.getLogger("sent2")
FRONTEND = Path(__file__).resolve().parent.parent / "frontend"

# A browser that cancels a request -- Leaflet does it for every tile that
# panned out of view before it arrived -- closes the connection under the
# server. On Windows the event loop reports each one as a ConnectionResetError
# with a full traceback, "Exception in callback
# _ProactorBasePipeTransport._call_connection_lost", which is a screenful of
# alarming text about nothing: the request was abandoned on purpose. Those are
# dropped; anything else goes to the loop's own handler as before.
QUIET = (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)


def quiet_disconnects(loop, context) -> None:
    if isinstance(context.get("exception"), QUIET):
        return
    loop.default_exception_handler(context)


@contextlib.asynccontextmanager
async def lifespan(_app):
    asyncio.get_running_loop().set_exception_handler(quiet_disconnects)
    yield


app = FastAPI(title="EarthViewer", version="1.0.0", lifespan=lifespan)


@app.exception_handler(Exception)
def anything_else(request, exc: Exception):
    """Turn an unexpected failure into an answer rather than a crash.

    Every one of these endpoints leans on somebody else's service, and a
    service can change its reply at any time. Each handler catches its own
    error class, which covers the failures that were thought of; this covers
    the ones that were not.

    It exists because of a real one. A free model returned a 200 whose content
    field was null -- legitimate, it does that for a refusal -- and the reader
    called .strip() on None. AttributeError is not any of the error classes
    the endpoints catch, so it went past all of them, and the layer answered
    an unreadable 500 instead of falling back to reading the reports without
    a model, which it was perfectly able to do.

    The traceback goes to the log, where it is useful. What the browser gets
    is one sentence it can put in a panel.
    """
    log.exception("unhandled error in %s", request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": f"{type(exc).__name__}: {exc}".strip()[:300]},
    )

# What the page in the browser is allowed to load, and from where.
#
# Most of this app's traffic goes out from Python, where a policy like this
# does nothing. What it constrains is the browser: map tiles, the webcam
# embeds, and the one library fetched from a CDN at runtime. Those are the
# parts that run somebody else's code in your session, and the reason to
# enumerate them is that anything not on this list simply does not load --
# including anything a compromised camera host or CDN might try to pull in.
#
# The frames are the point of it. A webcam page is another site's JavaScript
# running in your browser; the sandbox attribute on the iframe limits what it
# may do, and frame-src here limits which sites may be framed at all.
CSP = "; ".join([
    "default-src 'self'",
    # Leaflet and this app's own modules are served from here. jsDelivr carries
    # hls.js, fetched only when an HLS camera is opened.
    "script-src 'self' https://cdn.jsdelivr.net",
    # Inline styles are unavoidable: element styles are set from JavaScript all
    # over the interface, and every one of them is a string this code wrote.
    "style-src 'self' 'unsafe-inline'",
    # Map tiles come from several providers, and a rendered scene arrives as a
    # data: URL. blob: is the decoded seismogram.
    "img-src 'self' data: blob: "
    "https://server.arcgisonline.com https://*.rainviewer.com "
    "https://gibs.earthdata.nasa.gov "
    "https://imgproxy.windy.com https://www.ndbc.noaa.gov "
    "https://airtw.moenv.gov.tw https://ristmikud.tallinn.ee "
    "https://pics.starvisor.net https://www.customs.gov.by "
    "https://customs.gov.md "
    "https://eismoinfo.lt https://view.eumetsat.int "
    "https://imageserver.webcamera.pl",
    # Everything the browser fetches by script: this backend, the radar index,
    # and the HLS playlists and segments.
    # EarthCam serves its playlists from numbered video hosts that rotate, and
    # a playlist names its own segment host, so this one is a wildcard where
    # the others are exact. It widens the policy only across a domain already
    # trusted enough to be framed below.
    # The tile hosts appear here as well as in img-src because the map fetches
    # one tile from each service to read its status code. A refusal can arrive
    # as a perfectly valid picture, and an <img> never reveals that it came
    # with a 403 on it. This allows a GET of a URL already permitted as an
    # image, which widens nothing.
    # galata.ai numbers its CDN hosts (cdn-101 and cdn-104 have both served
    # the same camera, and a playlist may name another again for its
    # segments), so it is a wildcard for the same reason EarthCam is.
    # ipcamlive likewise: its streams live on numbered servers (s122 today)
    # that a camera is moved between. Already trusted to be framed below.
    "connect-src 'self' https://api.rainviewer.com "
    "https://server.arcgisonline.com "
    "https://*.streamlock.net https://*.vdotcameras.com "
    "https://*.earthcam.com https://*.galata.ai https://*.ipcamlive.com "
    "https://cdn.jsdelivr.net",
    "media-src 'self' blob: https://*.streamlock.net https://*.vdotcameras.com "
    "https://*.earthcam.com https://*.galata.ai https://*.ipcamlive.com",
    # The camera embeds, named one host at a time.
    # Only hosts a camera on the list actually embeds. A grant nothing uses is
    # a site allowed to load inside this page for no reason: www.earthcam.com
    # had been left here that way, though its one camera opens on its own site
    # and is never framed. A test now fails on a grant like that.
    "frame-src https://ipcamlive.com https://rtsp.me https://vkvideo.ru "
    "https://balticlivecam.com",
    # Nothing here submits a form, embeds a plugin, or should ever be framed
    # by anybody else.
    "form-action 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
])


@app.middleware("http")
async def security_headers(request, call_next):
    """Headers that only matter for the page, applied to everything.

    Cheaper and harder to forget than remembering to attach them to each of
    the handful of routes that return HTML.
    """
    response = await call_next(request)
    response.headers.setdefault("Content-Security-Policy", CSP)
    # A browser guessing at content types is how an image becomes a script.
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


# Who may talk to this API from a browser other than by being this app.
#
# Nobody, which is the point. This used to allow every origin, and that was a
# real hole rather than an untidy default: this server listens on loopback,
# and a page on any website the operator happened to have open could reach it
# — read every answer, drive a render, clear the AIS key — because the
# browser will happily send a cross-origin request to 127.0.0.1 and, with a
# wildcard, hand back the reply. The same-origin policy is the thing that
# normally stops a web page rummaging through what is running on your own
# machine, and the wildcard was switching it off.
#
# Nothing needed it. The page is served by this app, so every call it makes is
# same-origin and no CORS header is involved at all. The list below is empty
# rather than absent so that a deployment which really does serve the front
# end from somewhere else has one obvious place to name it.
CORS_ORIGINS: list[str] = []

if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware, allow_origins=CORS_ORIGINS,
        allow_methods=["GET", "POST"], allow_headers=["Content-Type"],
    )


# The last complaint written to the log, when it was written, and how many
# identical ones have arrived since. See _fail.
_said: tuple[str, float, int] = ("", 0.0, 0)
_said_lock = threading.Lock()
SAY_AGAIN_SECONDS = 60


def worth_saying(message: str, now: float,
                 last: tuple[str, float, int]) -> tuple[bool, str, tuple[str, float, int]]:
    """Whether to write this complaint to the log, and what to write.

    Returns (write it, what to write, the new state).

    Pulled out and pure because of what it is fixing. One playable loop of a
    ten-minute satellite is tens of tiles, all in flight together, all
    against the same host -- so when EUMETSAT stops answering, every one of
    them times out separately and writes the same three-line requests
    exception to the log. The reader gets a wall of identical text, in which
    the one fact ("EUMETSAT is not answering") is no easier to find than it
    would have been in silence, and any *other* failure that happens in the
    same minute is buried in it.

    So an identical message inside the window is counted rather than
    written, and the count is attached to the next thing that is.
    """
    was, at, missed = last
    if message == was and now - at < SAY_AGAIN_SECONDS:
        return False, "", (was, at, missed + 1)
    extra = f" (and {missed} more like the last one)" if missed else ""
    return True, message + extra, (message, now, 0)


def _fail(exc: Exception, status: int = 502) -> HTTPException:
    global _said
    message = str(exc)
    with _said_lock:
        write, said, _said = worth_saying(message, time.time(), _said)
    if write:
        log.warning("request failed: %s", said)
    return HTTPException(status_code=status, detail=message)


# ---------------------------------------------------------------------------
# Metadata
# ---------------------------------------------------------------------------


@app.get("/api/config")
def get_config() -> dict[str, Any]:
    """Everything the front end needs to build itself, in one call."""
    return {
        "demo": config.DEMO_MODE,
        "build": version.described(),
        "stac_url": config.STAC_URL,
        "collection": config.STAC_COLLECTION,
        "satellite": config.SATELLITE,
        "satellites": config.SATELLITES,
        "default_satellite": config.DEFAULT_SATELLITE,
        "composites": {
            k: {"label": v["label"], "bands": v["bands"], "hint": v["hint"],
                "sat": v["sat"],
                "band_labels": [config.BANDS[b]["label"] for b in v["bands"]]}
            for k, v in config.COMPOSITES.items()
        },
        "indices": {
            k: {"label": v["label"], "bands": v["bands"], "formula": v["formula"],
                "range": v["range"], "colormap": v["colormap"], "hint": v["hint"],
                "sat": v["sat"]}
            for k, v in config.INDICES.items()
        },
        # The one picture that is about a pair of dates rather than one.
        "change": {
            "label": config.CHANGE["label"],
            "hint": config.CHANGE["hint"],
            "range": config.CHANGE["range"],
            "colormap": config.CHANGE["colormap"],
            "sat": ["sentinel-1"],
        },
        "colormaps": {
            name: [composite._hex(composite.colormap_lut(name)[int(p * 255)])
                   for p in (0, .125, .25, .375, .5, .625, .75, .875, 1)]
            for name in config.COLORMAPS
        },
        "bands": config.BANDS,
        "vessels": {
            "source": vessels.SOURCE["label"],
            "bounds": list(vessels.SOURCE["bounds"]),
            "attribution": vessels.SOURCE["attribution"],
            "global_source": "aisstream.io",
            "global_key_set": aisstream.has_key(),
            "min_interval": aisstream.MIN_INTERVAL_SECONDS,
        },
        "connectivity": {
            "windows": {str(k): v for k, v in connectivity.WINDOWS.items()},
            "default_window": connectivity.DEFAULT_WINDOW,
            "history": {str(k): v for k, v in connectivity.HISTORY.items()},
            "area_history": {str(k): v for k, v in connectivity.AREA_HISTORY.items()},
            "attribution": connectivity.ATTRIBUTION,
        },
        "fires": {
            "windows": sorted(fires.WINDOWS),
            "sensors": {k: v["label"] for k, v in fires.SENSORS.items()},
            "attribution": "NASA FIRMS",
            "keyed": bool(fires.MAP_KEY),
        },
        "seismic": {
            "windows": {str(k): v for k, v in seismic.WINDOWS.items()},
            "trace_minutes": {str(k): v for k, v in seismic.TRACE_MINUTES.items()},
            "events": seismic.ATTRIBUTION["events"],
            "stations": seismic.ATTRIBUTION["stations"],
            "shake": shake.ATTRIBUTION,
        },
        "max_size": config.MAX_SIZE,
        "max_superres": config.MAX_SUPERRES,
        "superres_steps": [list(step) for step in config.SUPERRES_STEPS],
    }


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "demo": config.DEMO_MODE, "build": version.described(),
            "time": dt.datetime.utcnow().isoformat()}


# ---------------------------------------------------------------------------
# Search
# ---------------------------------------------------------------------------


@app.post("/api/aoi")
def describe_aoi(body: dict = Body(...)) -> dict:
    try:
        geom = normalise_aoi(body.get("aoi") or body.get("geometry"))
    except ValueError as exc:
        raise _fail(exc, 400)
    west, south, east, north = geometry_bounds(geom)
    return {
        "geometry": geom,
        "bounds": [west, south, east, north],
        "area_km2": round(geodesic_area_km2(geom), 4),
        "center": [(west + east) / 2, (south + north) / 2],
    }


@app.post("/api/search")
def search(body: dict = Body(...)) -> dict:
    try:
        geom = normalise_aoi(body.get("aoi") or body.get("geometry"))
        return stac.search_scenes(
            geom,
            start=body.get("start"),
            end=body.get("end"),
            max_cloud=float(body.get("max_cloud", 30)),
            limit=max(1, min(int(body.get("limit", stac.DEFAULT_LIMIT)),
                             stac.MAX_LIMIT)),
            demo=body.get("demo"),
            satellites=body.get("satellites") or body.get("satellite"),
        )
    except ValueError as exc:
        raise _fail(exc, 400)
    except stac.SceneSearchError as exc:
        raise _fail(exc)


@app.get("/api/passes")
def overpasses(
    lon: float = Query(..., ge=-180, le=180),
    lat: float = Query(..., ge=-85, le=85),
    satellite: str | None = Query(None),
) -> dict:
    """When either Sentinel last flew over this point, and when it next will."""
    try:
        return passes.next_passes(
            lon, lat, satellites=[satellite] if satellite else None)
    except passes.PassLookupError as exc:
        raise _fail(exc)


@app.post("/api/probe")
def probe(body: dict = Body(...)) -> dict:
    """What the satellite measured at one point, in its own units."""
    # The scene comes back from the page, so its asset addresses are whatever
    # the caller put in them. See raster.scene_is_safe. Refused with 400
    # rather than 502: the request is the thing at fault, not an upstream.
    try:
        scenes_are_safe(body)
    except BandReadError as exc:
        raise _fail(exc, 400)
    try:
        return service.probe(body)
    except (KeyError, ValueError, service.RenderError) as exc:
        raise _fail(exc, 400)
    except (BandReadError, stac.SceneSearchError) as exc:
        raise _fail(exc)


@app.get("/api/connectivity")
def internet_connectivity(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
    hours: int = Query(connectivity.DEFAULT_WINDOW, ge=1, le=24),
) -> dict:
    """RIPE Atlas probes in a rectangle: which are online, which just dropped.

    Asked from here rather than by the browser so that a panned map does not
    send RIPE a request per pan per viewer: one rectangle's answer is held for
    a couple of minutes, which is about how often a probe's status moves.
    """
    box = (west, south, east, north)
    if config.DEMO_MODE:
        return connectivity.demo(box, hours=hours)
    try:
        return connectivity.probes(box, hours=hours)
    except connectivity.ConnectivityError as exc:
        raise _fail(exc)


@app.get("/api/connectivity/area.png")
def connectivity_area_graph(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
    hours: int = Query(connectivity.DEFAULT_AREA_HISTORY, ge=1, le=168),
    # A shape clicked out corner by corner, as "lon,lat;lon,lat;...". When it
    # is given, the probes counted are the ones inside it, and the four edges
    # above are only the box RIPE is asked about.
    poly: str = Query("", max_length=8000),
    # The @Kaldockhi mark across the chart and in its corner; 0 leaves it off.
    mark: bool = Query(True),
) -> Response:
    """Every probe in a drawn area, as one line of how much of it was online.

    The figures the picture is about travel with it as headers too, so the
    window around it can say them without reading pixels.
    """
    corners = None
    if poly:
        try:
            corners = connectivity.read_corners(poly)
        except ValueError as exc:
            raise HTTPException(400, f"That shape could not be read: {exc}")
    elif west >= east or south >= north:
        raise HTTPException(400, "Draw the box from one corner to the opposite one.")
    box = connectivity.corners_box(corners) if corners else (west, south, east, north)
    if config.DEMO_MODE:
        found = connectivity.demo_area(box, hours, corners=corners)
    else:
        try:
            found = connectivity.area_history(box, hours, namer=gazetteer.region_at,
                                              corners=corners)
        except connectivity.ConnectivityError as exc:
            raise _fail(exc)
    if not found["members"]:
        raise HTTPException(404, "No RIPE Atlas probes were online in that box during the "
                                 "window. Try a larger area.")
    pct = lambda v: "" if v is None else str(round(100 * v))  # noqa: E731
    return Response(content=connectivity.plot_area(found, mark=mark), media_type="image/png", headers={
        "Cache-Control": "no-store",
        "X-Probes": str(found["members"]),
        "X-In-Box": str(found["in_box"]),
        "X-Now": pct(found["now"]),
        "X-Low": pct(found["low"]),
        # Header values are Latin-1. A region name in Cyrillic would not
        # survive the trip, so it is percent-encoded and decoded on the page.
        "X-Name": urllib.parse.quote(found["name"]),
        "Access-Control-Expose-Headers": "X-Probes, X-In-Box, X-Now, X-Low, X-Name",
    })


@app.get("/api/connectivity/probe.png")
def connectivity_probe_graph(
    id: int = Query(..., ge=1, le=10_000_000),
    hours: int = Query(connectivity.DEFAULT_HISTORY, ge=1, le=168),
    # Only read by the demo build, so a synthetic probe's graph agrees with
    # the colour of the dot that was clicked. The real one asks RIPE.
    state: str = Query("up", max_length=8),
    since: str = Query("", max_length=40),
) -> Response:
    """One probe's last day or week, drawn: online/offline, and round trip.

    Drawn here, like the seismograph traces, so a probe RIPE will not answer
    for says so in words rather than as a broken image.
    """
    if config.DEMO_MODE:
        found = connectivity.demo_history(id, hours, state=state, since=since or None)
    else:
        try:
            found = connectivity.history(id, hours)
        except connectivity.ConnectivityError as exc:
            raise _fail(exc)
    return Response(content=connectivity.plot(found), media_type="image/png",
                    # It moves on every few minutes, so a cached copy would
                    # quietly stop being live.
                    headers={"Cache-Control": "no-store"})


@app.get("/api/fires")
def active_fires(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
    hours: int = Query(24, ge=1, le=168),
) -> dict:
    """Every NASA FIRMS thermal detection in a rectangle, newest first."""
    try:
        return fires.active_fires((west, south, east, north), hours=hours)
    except fires.FireLookupError as exc:
        raise _fail(exc)


@app.get("/api/vessels")
def ships(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
    source: str = Query("digitraffic"),
) -> dict:
    """Every ship broadcasting AIS inside a rectangle."""
    box = (west, south, east, north)
    if config.DEMO_MODE:
        return {**vessels.demo_vessels(box), "next_in": aisstream.MIN_INTERVAL_SECONDS}
    if source == "aisstream":
        try:
            return aisstream.vessels_in(box)
        except aisstream.StreamError as exc:
            raise _fail(exc)
    try:
        return vessels.vessels_in(box)
    except vessels.VesselLookupError as exc:
        raise _fail(exc)


@app.get("/api/tracker")
def tracker_events() -> dict:
    """Air-threat reports from public Telegram channels, as map events.

    Every part of this stays on the server: Telegram is read here and the
    model runs here, so the browser never talks to either. What comes back is
    positions, areas and masses, already placed and already checked.
    """
    if config.DEMO_MODE:
        return tracker.demo()
    try:
        return tracker.refresh()
    except tracker.TrackerError as exc:
        # Not a failure of the endpoint: Ollama not running, a model not
        # pulled, a channel that would not answer. The map wants to keep
        # drawing what it already has and say why nothing new arrived, rather
        # than go blank on a 502.
        answer = tracker.current()
        answer["state"] = str(exc)
        return answer


@app.get("/api/tracker/outlines")
def tracker_outlines() -> dict[str, Any]:
    """The region boundaries, for the page to draw a map of its own.

    Not in the tracker feed, and that is the point of a separate endpoint:
    this is a few hundred kilobytes of borders that change about never, and
    the feed is fetched every thirty seconds. Asked for once, when somebody
    exports a picture.
    """
    return {"outlines": tracker.outlines()}


@app.get("/api/tracker/photo")
def tracker_photo(u: str = Query(..., max_length=600)):
    """One picture from a Telegram post, fetched here rather than by the page.

    The browser never talks to Telegram anywhere else in this layer, and it
    should not start for pictures: an <img> pointed straight at their CDN
    hands them the viewer's address every time a popup opens, which is a lot
    to give away for a thumbnail.

    Everything that makes this safe is in tracker.fetch_photo -- an allowlist
    of Telegram's own CDN, no redirects, an image content type and a size
    ceiling. An endpoint that fetches a URL from its caller is otherwise a way
    into whatever this process can reach and the caller cannot.
    """
    try:
        body, kind = tracker.fetch_photo(u)
    except tracker.TrackerError as exc:
        raise _fail(exc, status=400)
    return Response(content=body, media_type=kind, headers={
        # The files are immutable at their URL, so let the browser keep them:
        # a popup reopened should not refetch.
        "Cache-Control": "private, max-age=3600",
    })


@app.get("/api/ollama")
def ollama_status() -> dict:
    """Whether the local model is there, which one, and how to fix it.

    Its own endpoint, and a GET, because the page asks this on its own -- the
    daemon can be started after the page is open, and a panel that said "not
    connected" until a reload would be wrong more often than right.
    """
    return ollama.status()


@app.post("/api/tracker/dismiss")
def tracker_dismiss(body: dict = Body(...)) -> dict:
    """Take one mark off the map, or put it back.

    A POST rather than a DELETE because it is reversible and because the
    restore is the same operation with a flag -- two verbs for one toggle
    would be tidier REST and a worse thing to use.

    It hides a mark; it does not edit the record. The report stays in the
    stream, marked, so what a channel actually said is not something a browser
    can change.
    """
    ident = str(body.get("id") or "")[:160]
    if not ident:
        raise HTTPException(status_code=400, detail="no id given")
    if body.get("restore"):
        return {"restored": tracker.restore(ident),
                "dismissed": tracker.dismissed_now()}
    return {"removed": tracker.dismiss(ident),
            "dismissed": tracker.dismissed_now()}


@app.get("/api/quakes")
def earthquakes(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
    hours: int = Query(168, ge=1, le=720),
    min_magnitude: float = Query(2.5, ge=-1.0, le=10.0),
) -> dict:
    """Every earthquake the USGS has located inside a rectangle."""
    box = (west, south, east, north)
    if config.DEMO_MODE:
        return seismic.demo_quakes(box, hours=hours, min_magnitude=min_magnitude)
    try:
        return seismic.quakes(box, hours=hours, min_magnitude=min_magnitude)
    except seismic.SeismicLookupError as exc:
        raise _fail(exc)


@app.get("/api/mtg")
def mtg_layers(refresh: bool = Query(False)) -> dict:
    """Which MTG lightning layers EUMETSAT is serving, and how fresh they are.

    The tiles go straight from the browser to EUMETSAT; this only asks what
    exists and when it is from. A layer reaches the live list by declaring a
    recent frame -- never by being named the right thing.
    """
    if config.DEMO_MODE:
        return mtg.demo()
    try:
        return mtg.layers(refresh=refresh)
    except mtg.MTGError as exc:
        raise _fail(exc)


@app.get("/api/copernicus")
def copernicus_layers(refresh: bool = Query(False)) -> dict:
    """Sentinel-3 and Sentinel-5P, as live layers rather than as imagery.

    They are published as NetCDF granules, which the render pipeline -- built
    on windowed reads of cloud-optimised GeoTIFFs -- cannot use. EUMETSAT
    serves them as ordinary WMS, so that is how they arrive.
    """
    try:
        return _live_catalogue(refresh)
    except copernicus.CopernicusError as exc:
        raise _fail(exc)


def _live_catalogue(refresh: bool = False) -> dict:
    """EUMETSAT's families, GOES and NASA's, as one catalogue for the live panel.

    Either can be down without taking the other with it: NASA's family says
    its own problem, and if EUMETSAT is the one down the panel still gets
    NASA's layers.
    """
    if config.DEMO_MODE:
        found = copernicus.demo()
        found["families"] = copernicus.gather_fires(
            [*found["families"], gibs.goes_demo(), gibs.demo()])
        return found
    nasa = gibs.family(refresh=refresh)
    # GOES: the Americas every ten minutes, where Meteosat cannot see.
    goes = gibs.goes_family(refresh=refresh)
    try:
        found = copernicus.layers(refresh=refresh)
    except copernicus.CopernicusError:
        if not nasa["layers"] and not goes["layers"]:
            raise
        found = {"families": [], "wms": copernicus.TILES,
                 "attribution": gibs.ATTRIBUTION,
                 "live_within_hours": copernicus.LIVE_WITHIN.total_seconds() / 3600,
                 "days_offered": copernicus.DAYS_OFFERED}
    # Every fire product in one family at the top: see copernicus.gather_fires.
    found["families"] = copernicus.gather_fires([*found["families"], goes, nasa])
    return found


@app.get("/api/whereis")
def whereis(lat: float = Query(..., ge=-90, le=90),
            lon: float = Query(..., ge=-180, le=180)) -> dict:
    """The region a point is in, for the place name in a saved video.

    Never an error: a video with coordinates and no place name is a fine
    video, so a gazetteer that cannot answer is an empty answer.
    """
    if config.DEMO_MODE:
        return {"region": None}
    try:
        return {"region": gazetteer.region_at(lat, lon)}
    except gazetteer.GazetteerError:
        return {"region": None}


@app.get("/api/copernicus/history")
def copernicus_history(layer: str = Query(..., min_length=1, max_length=200),
                       hours: float = Query(48, gt=0, le=copernicus.MOST_HISTORY_HOURS),
                       days: int = Query(copernicus.AREA_DAYS, ge=1,
                                         le=copernicus.MOST_AREA_DAYS),
                       end: str = Query("", max_length=40),
                       every: int = Query(0, ge=0, le=24 * 60)) -> dict:
    """The frames of one live product over an area loop's period, oldest first.

    `hours` (Meteosat) or `days` (a satellite that flies over) back from
    `end`, or from the newest frame without one, a frame every `every`
    minutes (0: as often as fits). The page fetches one picture of the area
    per frame through /api/copernicus/wms, which holds them once fetched.
    """
    if end:
        try:
            when = dt.datetime.fromisoformat(end.replace("Z", "+00:00"))
        except ValueError:
            raise HTTPException(422, "end is not a date and time")
        if when.tzinfo is None:
            when = when.replace(tzinfo=dt.timezone.utc)
        end = when.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        return copernicus.history(_live_catalogue(), layer, hours, days,
                                  end=end or None, every=every or None)
    except copernicus.CopernicusError as exc:
        said = str(exc)
        raise _fail(exc, 400 if ("not a layer" in said or "holds this" in said) else 502)


@app.get("/api/copernicus/wms")
def copernicus_tile(request: Request) -> Response:
    """One WMS tile, fetched through this app rather than from the browser.

    Two reasons, and the second is the load-bearing one.

    Held here, a frame fetched once serves every later loop and every other
    person watching -- which is what makes eight hours of a ten-minute
    satellite playable rather than a download per pass.

    And served from this origin, a tile is an ordinary same-origin image. A
    cross-origin one taints any canvas it is drawn into and the browser then
    refuses to hand the pixels back, so the exported picture and the recorded
    video would both be impossible. Not a convenience: the feature cannot
    exist without it.
    """
    if config.DEMO_MODE:
        # Stand-ins, as the panel says: the demo build reaches nobody.
        return Response(content=copernicus.demo_tile(dict(request.query_params)),
                        media_type="image/png")
    try:
        body, kind, _hit = copernicus.tile(dict(request.query_params))
    except copernicus.CopernicusError as exc:
        raise _fail(exc)
    return Response(content=body, media_type=kind, headers={
        # A published frame of a fixed past moment never changes, so the
        # browser may keep it as long as it likes.
        "Cache-Control": "public, max-age=86400, immutable",
    })


# The video minimap's basemap, through this app: same-origin, so the canvas a
# video is drawn on stays readable even where a browser will not read Esri's
# own tiles across origins. One fixed service -- the map's dark canvas -- and
# whole numbers only, so this fetches nothing else.
MINIMAP_TILES = ("https://server.arcgisonline.com/ArcGIS/rest/services"
                 "/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}")
_minimap_tiles: dict[tuple[int, int, int], bytes] = {}


@app.get("/api/minimap/tile/{z}/{y}/{x}")
def minimap_tile(z: int, y: int, x: int) -> Response:
    if not (0 <= z <= 16 and 0 <= x < 2 ** z and 0 <= y < 2 ** z):
        raise HTTPException(404, "no such tile")
    key = (z, y, x)
    body = _minimap_tiles.get(key)
    if body is None:
        try:
            resp = requests.get(MINIMAP_TILES.format(z=z, y=y, x=x), timeout=10,
                                headers={"User-Agent": config.USER_AGENT})
        except requests.RequestException as exc:
            raise _fail(Exception(f"Esri basemap could not be reached: {type(exc).__name__}"))
        kind = resp.headers.get("Content-Type", "")
        if not resp.ok or not kind.startswith("image/"):
            raise _fail(Exception(f"Esri basemap answered {resp.status_code}"))
        body = resp.content
        if len(_minimap_tiles) > 2000:
            _minimap_tiles.clear()
        _minimap_tiles[key] = body
    return Response(content=body, media_type="image/png" if body[:4] == b"\x89PNG" else "image/jpeg",
                    headers={"Cache-Control": "public, max-age=604800"})


@app.get("/api/gibs/wms")
def gibs_tile(request: Request) -> Response:
    """One NASA GIBS tile, through this app for the same two reasons as
    EUMETSAT's: held once fetched, and same-origin so a video can be made."""
    if config.DEMO_MODE:
        return Response(content=copernicus.demo_tile(dict(request.query_params)),
                        media_type="image/png")
    try:
        body, kind, _hit = gibs.tile(dict(request.query_params))
    except gibs.GibsError as exc:
        raise _fail(exc)
    return Response(content=body, media_type=kind, headers={
        "Cache-Control": "public, max-age=86400, immutable",
    })


@app.get("/api/copernicus/held")
def copernicus_held() -> dict:
    """What the tile cache is holding. For the panel's "ready to play"."""
    return copernicus.tiles_held()


@app.post("/api/animate")
def animate(body: dict = Body(...)):
    """Several passes over one place, as one animated GIF.

    Each frame goes through the same render path a single picture does, so a
    frame and a saved picture are the same pixels rather than two code paths
    that drift apart.
    """
    scenes = body.get("scenes") or []
    if not scenes:
        raise _fail(ValueError("pick some dates to animate"), 400)
    try:
        scenes_are_safe(body)
    except BandReadError as exc:
        raise _fail(exc, 400)

    def one(scene: dict) -> bytes:
        made = service.render({**body, "scenes": [scene], "scene": scene,
                               "format": "png"})
        return made["bytes"]

    try:
        gif, dates = animation.animate(
            scenes, one,
            ms=int(body.get("ms") or animation.FRAME_MS),
            bounce=bool(body.get("bounce")))
    except animation.AnimateError as exc:
        raise _fail(exc, 400)
    except (ValueError, service.RenderError) as exc:
        raise _fail(exc, 400)
    except (BandReadError, stac.SceneSearchError) as exc:
        raise _fail(exc)
    stem = f"{scenes[0].get('satellite', 'imagery')}_{dates[0]}-{dates[-1]}"
    return Response(content=gif, media_type="image/gif", headers={
        "Content-Disposition": f'attachment; filename="{stem}_kaldockhi.gif"',
    })


@app.get("/api/selftest")
def selftest() -> dict:
    """Try every outside service this app depends on, and say what happened.

    Written because "fires, lightning and the rest don't work" is a report
    nobody can act on, from either end. Each layer talks to a different
    service, each fails quietly into its own panel, and none of them says
    whether the problem is the network here, a provider that has changed, or
    the code. This asks all of them at once and answers in one page.

    Only reachability -- one small request each, no keys sent, nothing
    interpreted. A service answering here and the layer still being empty is
    itself a useful result: it separates "cannot get there from this machine"
    from "got there and did not like the answer".
    """
    checks = [
        ("fires", "NASA FIRMS",
         f"{fires.FIRMS_ROOT}/api/area/csv/x/VIIRS_SNPP_NRT/-1,-1,1,1/1"),
        ("radar", "RainViewer", "https://api.rainviewer.com/public/weather-maps.json"),
        ("connectivity", "RIPE Atlas", connectivity.PROBES_URL + "?page_size=1"),
        ("lightning", "EUMETSAT View", mtg.WMS + "?service=WMS&request=GetCapabilities"),
        ("places", "Nominatim", config.NOMINATIM_URL + "?q=Kyiv&format=jsonv2&limit=1"),
        ("imagery", "Copernicus STAC", config.STAC_URL),
        ("reports", "Telegram preview",
         tracker.PREVIEW.format(channel=tracker.CHANNELS[0]["name"])),
        ("basemap", "Esri basemap tiles",
         "https://server.arcgisonline.com/ArcGIS/rest/services"
         "/World_Street_Map/MapServer/tile/3/2/4"),
    ]

    out = []
    for layer, name, url in checks:
        started = dt.datetime.now(dt.timezone.utc)
        row: dict[str, Any] = {"layer": layer, "service": name}
        try:
            resp = requests.get(url, timeout=15,
                                headers={"User-Agent": config.USER_AGENT},
                                stream=True)
            row["status"] = resp.status_code
            # 4xx from a probe URL is still proof the host is reachable, which
            # is the question being asked. Only a refusal to connect is a no.
            row["reached"] = True
            row["ok"] = resp.ok
            resp.close()
        except requests.RequestException as exc:
            row["reached"] = False
            row["ok"] = False
            row["why"] = f"{type(exc).__name__}: {exc}"[:200]
        row["ms"] = round(
            (dt.datetime.now(dt.timezone.utc) - started).total_seconds() * 1000)
        out.append(row)

    return {
        "checked": dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
        "demo": config.DEMO_MODE,
        "build": version.described(),
        "services": out,
        "unreachable": [r["service"] for r in out if not r["reached"]],
        "keys": {
            # Whether one is set, never what it is.
            "firms_map_key": bool(fires.MAP_KEY),
            "aisstream": aisstream.has_key(),
        },
    }


@app.get("/api/seismographs")
def seismographs(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
) -> dict:
    """Open seismograph stations in a rectangle, still recording today."""
    box = (west, south, east, north)
    if config.DEMO_MODE:
        return seismic.demo_stations(box)
    try:
        return seismic.stations(box)
    except seismic.SeismicLookupError as exc:
        raise _fail(exc)


@app.get("/api/shake")
def raspberry_shakes(refresh: bool = Query(False)) -> dict:
    """The Raspberry Shake seismographs, kept apart from the professional ones.

    Not a rectangle query like the one above, because these are four named
    instruments rather than an index: they were asked for by station code, and
    which four they are is a decision in the source rather than whatever
    happens to be inside the current view.
    """
    if config.DEMO_MODE:
        return shake.demo_stations()
    return shake.stations(refresh=refresh)


@app.get("/api/shake/near")
def raspberry_shakes_near(
    west: float = Query(..., ge=-180, le=180),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(..., ge=-180, le=180),
    north: float = Query(..., ge=-90, le=90),
) -> dict:
    """Every public Raspberry Shake recording now in a rectangle, beyond the
    named ones. Never an error: no answer is an empty map that says why."""
    box = (west, south, east, north)
    if config.DEMO_MODE:
        return shake.demo_near(box)
    return shake.near(box)


@app.get("/api/seismographs/trace.png")
def seismograph_trace(
    network: str = Query(..., min_length=1, max_length=8),
    station: str = Query(..., min_length=1, max_length=8),
    channel: str = Query("BHZ", min_length=2, max_length=4),
    loc: str = Query("", max_length=2),
    minutes: int = Query(60, ge=1, le=1440),
) -> Response:
    """The last few minutes of ground motion at one station, plotted.

    Proxied rather than linked so a station with nothing to give says so in
    words, instead of the browser showing a broken image and leaving the
    reader to guess whether the instrument or the app is at fault.
    """
    if config.DEMO_MODE:
        png = seismic.demo_trace(network, station, channel, minutes=minutes)
    else:
        try:
            png = seismic.trace(network, station, channel, loc=loc, minutes=minutes)
        except seismic.SeismicLookupError as exc:
            raise _fail(exc)
    return Response(
        content=png, media_type="image/png",
        # The window ends a couple of minutes ago and moves on, so a cached
        # copy would quietly stop being live.
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/vessels/key")
def ais_key(body: dict = Body(...)) -> dict:
    """Hand the app an aisstream API key, or take it away again.

    Kept in memory for as long as the process lives and written nowhere. It
    is the operator's own key on the operator's own machine, and it should not
    outlive the run.
    """
    ok = aisstream.set_key(body.get("key"))
    return {"set": ok, "min_interval": aisstream.MIN_INTERVAL_SECONDS}


@app.post("/api/vessels/test")
def ais_test() -> dict:
    """Try the key once, over busy water, and say exactly what happened.

    Outside the five-minute floor on purpose: it is the button someone
    presses when the map is empty and guessing has stopped being useful.
    """
    return aisstream.test_key()


@app.get("/api/weather")
def weather_at(
    lon: float = Query(..., ge=-180, le=180),
    lat: float = Query(..., ge=-90, le=90),
) -> dict:
    """Weather now and for the next few days, at one point.

    Sits beside the pass prediction because the two answer one question
    between them: when there will be a picture, and whether there will be
    anything visible in it.
    """
    if config.DEMO_MODE:
        return weather.demo(lon, lat)
    try:
        return weather.at(lon, lat)
    except weather.WeatherError as exc:
        raise _fail(exc)


@app.get("/api/geocode")
def geocode(q: str = Query(..., min_length=2)) -> dict:
    # The search box wants a list to choose from, so it asks Nominatim
    # directly rather than through the gazetteer, which answers with the one
    # best match. They share the rate limit, because Nominatim's policy is
    # about this process and not about which of its functions is calling.
    gazetteer.wait_turn()
    try:
        resp = requests.get(
            config.NOMINATIM_URL,
            params={"q": q, "format": "jsonv2", "limit": 8, "polygon_geojson": 0},
            headers={"User-Agent": config.USER_AGENT},
            timeout=20,
        )
        resp.raise_for_status()
    except requests.RequestException as exc:
        raise _fail(exc)
    return {
        "results": [
            {
                "name": r.get("display_name"),
                "lat": float(r["lat"]),
                "lon": float(r["lon"]),
                "bbox": [float(v) for v in r["boundingbox"]] if r.get("boundingbox") else None,
                "type": r.get("type"),
            }
            for r in resp.json()
        ]
    }


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


# What a download's filename may be made of.
#
# The stem is built from the scene, and a scene arrives in the request body,
# so a quote or a newline in it lands in a response header. A newline there is
# header injection; a quote is a second filename in the same Content-
# Disposition. Neither is a plausible date, so the answer is to keep the
# characters a filename actually needs and drop the rest.
FILENAME_OK = set(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.")


def filename_stem(stem: str, fallback: str = "imagery") -> str:
    """A download filename with nothing in it that could be a header."""
    kept = "".join(c if c in FILENAME_OK else "_" for c in str(stem))
    kept = kept.strip("._")[:120]
    return kept or fallback


def _network_stem(meta: dict) -> str:
    """'_sen2sr', '_sr4rs' or nothing: which network drew it."""
    network = (meta.get("neural") or {}).get("network") or (
        "sen2sr" if meta.get("sen2sr") else "")
    return f"_{network}" if network else ""


def _render_response(result: dict, download: bool, stem: str):
    if download:
        ext = {"image/tiff": "tif", "image/jpeg": "jpg",
               "image/png": "png"}.get(result["media_type"], "bin")
        return Response(
            content=result["bytes"],
            media_type=result["media_type"],
            headers={"Content-Disposition":
                     f'attachment; filename="{filename_stem(stem)}.{ext}"'},
        )
    return JSONResponse({
        "image": f"data:{result['media_type']};base64,"
                 + base64.b64encode(result["bytes"]).decode(),
        "meta": result["meta"],
    })


@app.get("/api/sen2sr")
def sen2sr_status() -> dict:
    """Whether the SEN2SR button can run, and what it needs if not."""
    return neural.status()


def _from_this_page(request: Request) -> bool:
    """Whether a request came from the app's own page.

    Installing packages is the one thing this API does to the machine rather
    than for the page, so it is not left to the same-origin policy alone: a
    form or a no-CORS fetch from any website can still SEND a POST to
    127.0.0.1 even though it cannot read the answer. A JSON body forces a
    preflight that nothing here answers, and an Origin naming anywhere else
    is refused outright.
    """
    kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if kind != "application/json":
        return False
    origin = request.headers.get("origin")
    if origin is None:
        return True
    host = request.headers.get("host", "")
    return urllib.parse.urlsplit(origin).netloc == host


@app.post("/api/sen2sr/install")
def sen2sr_install(request: Request, body: dict = Body(default={})) -> dict:
    """Install PyTorch and SEN2SR, on a thread. Poll /api/sen2sr for progress.

    Nothing about WHAT is installed comes from the request: it is the fixed
    list in neural.NEEDS, and the body is ignored.
    """
    if not _from_this_page(request):
        raise HTTPException(status_code=403, detail="Not from this app's page")
    if not neural.missing():
        return neural.status()
    neural.install_in_background()
    return neural.status()


@app.get("/api/sr4rs")
def sr4rs_status() -> dict:
    """Whether the SR4RS button can run, and what it needs if not."""
    return sr4rs.status()


@app.post("/api/sr4rs/install")
def sr4rs_install(request: Request, body: dict = Body(default={})) -> dict:
    """Set up SR4RS's own TensorFlow runtime, on a thread. Poll /api/sr4rs.

    As for SEN2SR: what is installed is the fixed list in sr4rs.install_steps,
    and the body is ignored.
    """
    if not _from_this_page(request):
        raise HTTPException(status_code=403, detail="Not from this app's page")
    if not sr4rs.runtime_ready():
        sr4rs.install_in_background()
    return sr4rs.status()


# ---------------------------------------------------------------------------
# Change map: where the ground changed between two dates, from Sentinel-1
# radar (backend/changemap, ported from the Satellite Change Map app).
# ---------------------------------------------------------------------------


def _page_only(request: Request) -> None:
    """Refuse a request that did not come from this app's own page."""
    if not _from_this_page(request):
        raise HTTPException(status_code=403, detail="Not from this app's page")


def _change_fail(exc: Exception) -> HTTPException:
    return _fail(exc, 400 if isinstance(exc, changejobs.ChangeError) else 502)


@app.post("/api/change/plan")
def change_plan(body: dict = Body(...)) -> dict:
    """Which images a comparison would use and how much it would download.
    Nothing is downloaded but the catalogue's answer."""
    try:
        return changejobs.plan(body)
    except (changejobs.ChangeError, changeengine.source.SourceError) as exc:
        raise _change_fail(exc)


@app.post("/api/change/run")
def change_run(request: Request, body: dict = Body(...)) -> dict:
    """Start making a change map on a thread. Poll /api/change/job."""
    _page_only(request)
    try:
        return changejobs.start(body)
    except changejobs.ChangeError as exc:
        raise _change_fail(exc)


@app.get("/api/change/job")
def change_job() -> dict:
    return changejobs.status()


@app.get("/api/change/result/{key}")
def change_result(key: str, request: Request) -> dict:
    """A change map at one detection setting: overlay, radar images, spots,
    summary. Changing the setting is a new call, answered from memory."""
    try:
        name, det = changejobs.detection_from(dict(request.query_params))
        return changeview.result_view(changejobs.load(key), name, det)
    except changejobs.ChangeError as exc:
        raise _change_fail(exc)


@app.get("/api/change/saved")
def change_saved() -> dict:
    return {"saved": changejobs.saved()}


@app.delete("/api/change/saved/{key}")
def change_forget(key: str, request: Request) -> dict:
    origin = request.headers.get("origin")
    if origin is not None and urllib.parse.urlsplit(origin).netloc != request.headers.get("host", ""):
        raise HTTPException(status_code=403, detail="Not from this app's page")
    try:
        changejobs.forget(key)
    except changejobs.ChangeError as exc:
        raise _change_fail(exc)
    return {"saved": changejobs.saved()}


CHANGE_KINDS = {
    "png": ("image/png", "png"), "jpeg": ("image/jpeg", "jpg"),
    "csv": ("text/csv", "csv"), "geojson": ("application/geo+json", "geojson"),
    "tif": ("image/tiff", "tif"), "zip": ("application/zip", "zip"),
}


@app.get("/api/change/export/{key}")
def change_export(key: str, request: Request,
                  kind: str = Query("png"),
                  background: str = Query("satellite"),
                  watermark: str = Query("@Kaldockhi", max_length=60),
                  numbers: bool = Query(True)) -> Response:
    """A change map saved as a file: the picture, the spots, GeoJSON, a
    GeoTIFF of the change, or a zip of everything."""
    if kind not in CHANGE_KINDS:
        raise HTTPException(status_code=400, detail="Not a kind of file this can make")
    try:
        name, det = changejobs.detection_from(dict(request.query_params))
        result = changejobs.load(key)
    except changejobs.ChangeError as exc:
        raise _change_fail(exc)
    if config.DEMO_MODE:
        background = "radar"      # the demo reaches nobody, Esri included
    background = background if background in ("satellite", "radar") else "satellite"
    p = result.params
    stem = filename_stem(f"change_{p.label}_{p.start}_{p.end}_{name.lower()}")
    if kind in ("png", "jpeg", "zip"):
        picture, _note = changeexport.export_image(
            result, det, name, background=background, watermark=watermark,
            numbers=numbers, fmt="JPEG" if kind == "jpeg" else "PNG")
    if kind in ("png", "jpeg"):
        body = picture
    elif kind == "csv":
        body = changeexport.spots_csv(result, det).encode()
    elif kind == "geojson":
        body = changefiles.spots_geojson(result, det).encode()
    elif kind == "tif":
        body = changefiles.change_geotiff(result, det)
    else:
        body = changefiles.bundle(result, name, det, stem, picture)
    media, ext = CHANGE_KINDS[kind]
    return Response(content=body, media_type=media, headers={
        "Content-Disposition": f'attachment; filename="{stem}.{ext}"'})


@app.post("/api/render")
def render(body: dict = Body(...), download: bool = Query(False)):
    # See the note in probe(): the addresses in a scene are the caller's.
    try:
        scenes_are_safe(body)
    except BandReadError as exc:
        raise _fail(exc, 400)
    try:
        result = service.render(body)
    except (ValueError, service.RenderError) as exc:
        raise _fail(exc, 400)
    except (BandReadError, stac.SceneSearchError) as exc:
        raise _fail(exc)
    meta = result["meta"]
    stem = (f"{meta.get('satellite', 'sentinel-2').replace('-', '')}"
            f"_{meta['scene'].get('date', 'scene')}"
            f"_{meta.get('index') or meta.get('preset')}"
            f"{_network_stem(meta)}")
    return _render_response(result, download, stem)


# ---------------------------------------------------------------------------
# Static front end
# ---------------------------------------------------------------------------

if FRONTEND.exists():
    app.mount("/js", StaticFiles(directory=FRONTEND / "js"), name="js")
    app.mount("/css", StaticFiles(directory=FRONTEND / "css"), name="css")
    app.mount("/vendor", StaticFiles(directory=FRONTEND / "vendor"), name="vendor")
    app.mount("/icons", StaticFiles(directory=FRONTEND / "icons"), name="icons")

    @app.get("/")
    def index():
        return FileResponse(FRONTEND / "index.html")

    @app.get("/manifest.webmanifest")
    def manifest():
        return FileResponse(FRONTEND / "manifest.webmanifest",
                            media_type="application/manifest+json")

    @app.get("/sw.js")
    def service_worker():
        # Must be served from the root for the worker to control the whole app.
        return FileResponse(
            FRONTEND / "sw.js",
            media_type="text/javascript",
            headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"},
        )

    @app.get("/favicon.ico")
    def favicon():
        return FileResponse(FRONTEND / "icons" / "favicon.ico")
