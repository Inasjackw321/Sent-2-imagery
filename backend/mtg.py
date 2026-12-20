"""Lightning from Meteosat Third Generation, over Europe and Africa.

MTG-I1 carries the Lightning Imager: four cameras on a satellite parked over
the Gulf of Guinea, watching the whole disc a thousand times a second for the
flash of a stroke. It sees Europe, Africa, the Middle East and the Atlantic --
which is the half of the world the American satellites cannot see, and the half
this app is mostly pointed at.

EUMETSAT publishes it through their View service as ordinary WMS, no account
and no key, which is why this can be a map layer rather than a data pipeline.

Nothing here names a layer. EUMETSAT publishes a capabilities document saying
what it serves and for what times, so this reads that and uses what is actually
there.

The important part is the liveness test, and it is deliberately not about
names. The last attempt at this feature failed by matching a product whose name
said "lightning" and whose contents were a twenty-year average, drawn on a live
map as though it were tonight. Names cannot be trusted to say that. Timestamps
can: every WMS layer declares the times it holds, so a layer is offered here
only if its newest frame is recent enough to be about now. A climatology
declares a range ending years ago and is refused by arithmetic rather than by
vocabulary -- which is a guarantee, not a hope.
"""

from __future__ import annotations

import datetime as dt
import re
import threading
import time
import xml.etree.ElementTree as ET
from typing import Any

import requests

from . import config

ATTRIBUTION = "EUMETSAT · MTG Lightning Imager"

# Where MTG can see. It sits at zero degrees longitude over the equator, so
# unlike the American satellites this one is looking straight at the part of
# the world this app is mostly used for.
COVERAGE = (
    "MTG sits over the Gulf of Guinea and sees Europe, Africa, the Middle East "
    "and the Atlantic. The Americas, Asia and the Pacific are over its horizon."
)

# The centre of the disc, and how far from it the instrument still sees.
SUB_SATELLITE_LON = 0.0
REACH_DEGREES = 70.0

# EUMETSAT's own catalogue of what View serves.
CAPABILITIES = ("https://view.eumetsat.int/geoserver/ows"
                "?service=WMS&version=1.3.0&request=GetCapabilities")

# Where the browser asks for the pictures themselves.
WMS = "https://view.eumetsat.int/geoserver/ows"

# How fresh the newest frame has to be for a layer to count as live.
#
# The Lightning Imager publishes accumulated products every few minutes, so an
# hour is generous. What this number really does is refuse anything older by a
# wide margin -- a climatology, a case study, a reprocessed archive -- whatever
# its name suggests.
LIVE_WITHIN = dt.timedelta(hours=6)

# What to look for. LI is the lightning instrument; FCI is the imager whose
# infrared makes the cloud tops the flashes sit in.
LIGHTNING = ("li_", "lightning", "lfl", "afa", "acc_flash")
BACKDROP = ("fci", "ir_", "infrared", "cloud", "truecolour", "true_colour")

# The catalogue is large and changes rarely.
CACHE_SECONDS = 3 * 3600

_WMS_NS = "{http://www.opengis.net/wms}"

_lock = threading.Lock()
_cached: dict[str, Any] | None = None
_cached_at = 0.0


class MTGError(RuntimeError):
    pass


def _text(node: ET.Element, tag: str) -> str | None:
    found = node.find(f"{_WMS_NS}{tag}")
    if found is None:
        found = node.find(tag)
    return found.text if found is not None else None


def newest_time(extent: str) -> dt.datetime | None:
    """The most recent instant a WMS time dimension covers.

    Three shapes turn up: a bare list of instants, a start/end/period
    interval, and a mixture. The end of an interval is its newest point, and
    for a list it is the last entry -- but only after sorting, because nothing
    guarantees the order.
    """
    if not extent:
        return None
    stamps: list[dt.datetime] = []
    for part in extent.replace("\n", "").split(","):
        piece = part.strip()
        if not piece:
            continue
        # start/end/period -- the middle term is the one that matters.
        if "/" in piece:
            piece = piece.split("/")[1]
        try:
            stamps.append(dt.datetime.fromisoformat(piece.replace("Z", "+00:00")))
        except ValueError:
            continue
    if not stamps:
        return None
    newest = max(stamps)
    if newest.tzinfo is None:
        newest = newest.replace(tzinfo=dt.timezone.utc)
    return newest


def oldest_time(extent: str) -> dt.datetime | None:
    """The earliest instant a WMS time dimension covers -- how far back it goes.

    The same three shapes as newest_time: the start of an interval, or the
    first of a list once sorted.
    """
    if not extent:
        return None
    stamps: list[dt.datetime] = []
    for part in extent.replace("\n", "").split(","):
        piece = part.strip().split("/")[0].strip()
        if not piece:
            continue
        try:
            when = dt.datetime.fromisoformat(piece.replace("Z", "+00:00"))
        except ValueError:
            continue
        stamps.append(when if when.tzinfo else when.replace(tzinfo=dt.timezone.utc))
    return min(stamps) if stamps else None


_PERIOD = re.compile(
    r"^P(?:(?P<days>\d+)D)?(?:T(?:(?P<hours>\d+)H)?(?:(?P<mins>\d+)M)?"
    r"(?:(?P<secs>\d+)S)?)?$", re.I)


def period_of(extent: str) -> dt.timedelta | None:
    """How far apart a WMS time dimension's frames are, if it says.

    The third term of a start/end/period interval, which is where a service
    that publishes on a cadence writes that cadence down. A satellite
    photographing its disc every ten minutes says PT10M here, and that is the
    difference between animating what it actually published and animating a
    guess about how often it publishes.

    Only the plain shapes. ISO 8601 durations can carry years and months,
    which are not a fixed number of seconds and are not what any of these
    services use -- a period this cannot read is no period rather than a
    wrong one.
    """
    if not extent:
        return None
    steps: list[dt.timedelta] = []
    for part in extent.replace("\n", "").split(","):
        bits = part.strip().split("/")
        if len(bits) < 3:
            continue
        got = _PERIOD.match(bits[2].strip())
        if not got:
            continue
        span = dt.timedelta(
            days=int(got.group("days") or 0),
            hours=int(got.group("hours") or 0),
            minutes=int(got.group("mins") or 0),
            seconds=int(got.group("secs") or 0))
        if span > dt.timedelta(0):
            steps.append(span)
    # The finest, where a layer declares several intervals: an archive at one
    # frame a day beside a live interval at one every ten minutes is common,
    # and the live one is the one being animated.
    return min(steps) if steps else None


def _stamp(when: dt.datetime) -> str:
    """An instant in the form WMS wants: UTC, seconds, trailing Z."""
    return when.astimezone(dt.timezone.utc).replace(
        microsecond=0).isoformat().replace("+00:00", "Z")


# Every instant each layer's catalogue entry lists, over the last month, by
# layer name. Kept here rather than sent to the page -- a month of ten-minute
# frames is four thousand of them per product -- for the area loop, which
# asks only for frames that exist instead of a regular grid that may run
# through gaps in the archive.
HELD: dict[str, tuple[dt.datetime, ...]] = {}
HELD_DAYS = 31


def _stamp_of(piece: str) -> dt.datetime | None:
    try:
        when = dt.datetime.fromisoformat(piece.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=dt.timezone.utc)


def instants(extent: str, since: dt.datetime) -> tuple[dt.datetime, ...]:
    """Every instant a WMS time dimension holds from `since` on, sorted.

    A list names each one. An interval with a period stands for every step
    from its start to its end, and is expanded. An interval with no period
    stands for a continuum and names nothing -- so nothing is added for it.
    """
    out: set[dt.datetime] = set()
    for part in (extent or "").replace("\n", "").split(","):
        bits = [b.strip() for b in part.strip().split("/")]
        if not bits or not bits[0]:
            continue
        if len(bits) == 1:
            when = _stamp_of(bits[0])
            if when is not None and when >= since:
                out.add(when)
            continue
        start, end = _stamp_of(bits[0]), _stamp_of(bits[1])
        step = period_of(part) if len(bits) >= 3 else None
        if start is None or end is None or not step:
            continue
        first = start if start >= since else start + step * -(-(since - start) // step)
        when = first
        while when <= end and len(out) < 20000:
            out.add(when)
            when += step
    return tuple(sorted(out))


def _entry(node: ET.Element, name: str,
           title: str) -> tuple[dt.datetime | None, dict[str, Any]]:
    default = None
    extent = ""
    for dim in list(node.findall(f"{_WMS_NS}Dimension")) + list(node.findall("Dimension")):
        if (dim.get("name") or "").lower() != "time":
            continue
        default = dim.get("default")
        extent = (dim.text or "").strip()
    newest = newest_time(extent) or newest_time(default or "")
    if newest is not None and extent:
        HELD[name] = instants(extent, newest - dt.timedelta(days=HELD_DAYS))
    return newest, {
        "id": name,
        "title": title,
        # How often it publishes, where it says so. Read here rather than
        # assumed per satellite, because the assumption is only needed when
        # the catalogue is silent.
        "step_minutes": (
            round(step.total_seconds() / 60)
            if (step := period_of(extent) or period_of(default or "")) else None),
        # Handed to WMS as the TIME parameter, so it is normalised to the
        # trailing-Z form servers expect rather than passed on as whatever the
        # catalogue happened to write. GeoServer accepts +00:00 but not every
        # WMS does, and this costs nothing.
        "time_default": _stamp(newest) if newest else default,
        "newest": _stamp(newest) if newest else None,
        # How far back the service holds it, so a request for history knows
        # where to stop rather than finding out one refused frame at a time.
        "oldest": _stamp(oldest) if (oldest := oldest_time(extent)) else None,
    }


def parse_layers(xml: str, now: dt.datetime | None = None) -> dict[str, Any]:
    """Sort EUMETSAT's catalogue into what this app can use.

    `live` is the whole point: a layer earns that list by declaring a recent
    frame, not by being called the right thing.
    """
    now = now or dt.datetime.now(dt.timezone.utc)
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise MTGError(f"EUMETSAT sent a catalogue that would not parse: {exc}") from exc

    live: list[dict[str, Any]] = []
    stale: list[dict[str, Any]] = []
    imagery: list[dict[str, Any]] = []

    for node in root.iter(f"{_WMS_NS}Layer"):
        name = _text(node, "Name")
        if not name:
            # A grouping layer with no name of its own cannot be requested.
            continue
        title = _text(node, "Title") or name
        low = f"{name} {title}".lower()

        is_lightning = any(word in low for word in LIGHTNING)
        is_backdrop = any(word in low for word in BACKDROP)
        if not (is_lightning or is_backdrop):
            continue

        newest, entry = _entry(node, name, title)
        fresh = newest is not None and now - newest <= LIVE_WITHIN
        entry["live"] = fresh
        entry["age_minutes"] = (
            round((now - newest).total_seconds() / 60) if newest else None)

        if is_lightning:
            (live if fresh else stale).append(entry)
        elif fresh:
            imagery.append(entry)

    for group in (live, stale, imagery):
        group.sort(key=lambda item: item["id"])
    return {"live": live, "stale": stale, "imagery": imagery}


_xml: str | None = None
_xml_at = 0.0
_xml_renewing = False
# The renewal running now, if any. Held so a caller -- the tests -- can wait
# for it to finish rather than guessing how long it takes.
_renewal: threading.Thread | None = None

# How old the catalogue may get before it is fetched again in the background.
#
# The catalogue is what says which frame is newest. Held for three hours, a
# satellite that publishes every ten minutes was being offered a "newest"
# frame up to three hours old, and the panel's own fifteen-minute refresh
# could not move it on -- every refresh got the same stale document back. So
# the newest frame here is now at most this far behind EUMETSAT, plus however
# long EUMETSAT takes to publish.
#
# Nobody waits for it. Past this age the held copy is still answered at once
# and a fresh one is fetched behind it; only a catalogue past CACHE_SECONDS,
# or none at all, is waited for.
CAPABILITIES_FRESH_SECONDS = 10 * 60


def capabilities(refresh: bool = False) -> str:
    """EUMETSAT's catalogue, as it came. Never more than ten minutes behind.

    Shared rather than fetched per feature. The same document lists the
    lightning products, the Sentinel-3 imagery and everything else EUMETSAT
    serves, and it is a large file -- downloading it once per layer that wants
    a look would be three copies of several megabytes for no reason.

    Stale-while-revalidate: a copy older than CAPABILITIES_FRESH_SECONDS is
    still answered immediately, and the fresh one is fetched on a thread of
    its own. The panel opens on what is held rather than on a multi-megabyte
    download, and the next ask gets the newer frames.
    """
    global _xml_renewing, _renewal
    now = time.time()
    with _lock:
        held, age = _xml, now - _xml_at
        if held is not None and not refresh and age < CACHE_SECONDS:
            if age >= CAPABILITIES_FRESH_SECONDS and not _xml_renewing:
                _xml_renewing = True
                _renewal = threading.Thread(target=_renew_capabilities, daemon=True)
                _renewal.start()
            return held
    return _fetch_capabilities()


def _fetch_capabilities() -> str:
    """Download the catalogue and hold it. Raises MTGError."""
    global _xml, _xml_at
    try:
        resp = requests.get(CAPABILITIES, timeout=40,
                            headers={"User-Agent": config.USER_AGENT})
    except requests.RequestException as exc:
        raise MTGError(f"EUMETSAT View could not be reached: {exc}") from exc
    if not resp.ok:
        raise MTGError(f"EUMETSAT View answered {resp.status_code}")
    with _lock:
        _xml, _xml_at = resp.text, time.time()
    return resp.text


def wait_for_renewal(timeout: float = 10.0) -> None:
    """Block until any background renewal has finished. For the tests."""
    running = _renewal
    if running is not None:
        running.join(timeout)


def _renew_capabilities() -> None:
    """The background half. A failure keeps the copy already held."""
    global _xml_renewing
    try:
        _fetch_capabilities()
    except MTGError:
        # The held copy goes on being answered, and the next ask past the
        # fresh window tries again. A catalogue a few minutes staler than
        # wanted is a better answer than an error.
        pass
    finally:
        with _lock:
            _xml_renewing = False


def _fetch() -> dict[str, Any]:
    xml = capabilities()
    found = parse_layers(xml)
    found["catalogue_size"] = xml.count("<Name>")
    return found


def layers(refresh: bool = False) -> dict[str, Any]:
    """The MTG layers EUMETSAT is serving now, live ones first."""
    global _cached, _cached_at
    with _lock:
        if _cached is not None and not refresh \
                and time.time() - _cached_at < CACHE_SECONDS:
            return dict(_cached)

    found = _fetch()
    answer = {
        **found,
        "wms": WMS,
        "attribution": ATTRIBUTION,
        "coverage": COVERAGE,
        "live_within_hours": LIVE_WITHIN.total_seconds() / 3600,
    }
    with _lock:
        _cached = answer
        _cached_at = time.time()
    return dict(answer)


# ---------------------------------------------------------------------------
# Demo
# ---------------------------------------------------------------------------


def demo() -> dict[str, Any]:
    """The same shape as a live answer, for the build with no network."""
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    recent = _stamp(now - dt.timedelta(minutes=5))
    return {
        "live": [
            {"id": "mtg_fd:li_afa", "title": "Accumulated Flash Area (demo)",
             "time_default": recent, "newest": recent, "age_minutes": 5, "live": True},
            {"id": "mtg_fd:li_afr", "title": "Accumulated Flash Radiance (demo)",
             "time_default": recent, "newest": recent, "age_minutes": 5, "live": True},
        ],
        "stale": [],
        "imagery": [
            {"id": "mtg_fd:ir105", "title": "FCI infrared 10.5 µm (demo)",
             "time_default": recent, "newest": recent, "age_minutes": 5, "live": True},
        ],
        "catalogue_size": 3,
        "wms": WMS,
        "attribution": "synthetic",
        "coverage": COVERAGE,
        "live_within_hours": LIVE_WITHIN.total_seconds() / 3600,
    }
