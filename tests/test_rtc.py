"""Sentinel-1 drawn from its terrain-corrected copy where one exists.

GRD is placed on the map by a sparse grid of control points and resampled
twice; the Planetary Computer's RTC copy of the same pass is already on a
real 10 m map grid, terrain corrected and calibrated. Used when every pass
of a render has one, the GRD otherwise, and never an error either way.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend import raster, service, stac  # noqa: E402

GRD = {"id": "S1A_IW_GRDH_1SDV_20261201T050000_20261201T050025_056000_06D000",
       "satellite": "sentinel-1", "source": "planetary-computer", "date": "2026-12-01",
       "assets": {"vv": "https://example.test/vv.tiff", "vh": "https://example.test/vh.tiff"},
       "polarisations": ["VV", "VH"], "demo": False}


class Resp:
    def __init__(self, code=200, body=None):
        self.status_code = code
        self._body = body or {}

    def json(self):
        return self._body


ITEM = {"id": GRD["id"] + "_rtc", "assets": {
    "vv": {"href": "https://rtc.example.test/vv.tif"},
    "vh": {"href": "https://rtc.example.test/vh.tif"},
    "rendered_preview": {"href": "https://rtc.example.test/preview.png"}}}


@pytest.fixture(autouse=True)
def fresh():
    stac._rtc_held.clear()
    yield
    stac._rtc_held.clear()


def test_the_rtc_id_is_the_grd_id_with_rtc_on_the_end():
    assert stac.rtc_id(GRD["id"]) == GRD["id"] + "_rtc"
    assert stac.rtc_id(GRD["id"] + ".SAFE") == GRD["id"] + "_rtc"
    assert stac.rtc_id(GRD["id"] + "_rtc") == GRD["id"] + "_rtc"


def test_a_pass_with_a_copy_is_swapped_for_it_and_signed_for_its_own_collection():
    asked = []
    got = stac.rtc_scene(GRD, get=lambda url, timeout=None: asked.append(url) or Resp(body=ITEM))
    assert asked[0].endswith("/collections/sentinel-1-rtc/items/" + GRD["id"] + "_rtc")
    assert got["rtc"] and got["collection"] == "sentinel-1-rtc"
    assert got["assets"] == {"vv": "https://rtc.example.test/vv.tif",
                             "vh": "https://rtc.example.test/vh.tif"}
    assert got["date"] == GRD["date"] and got["grd_id"] == GRD["id"]
    # Held: not asked again.
    stac.rtc_scene(GRD, get=lambda *a, **k: pytest.fail("asked twice"))


def test_no_copy_or_no_answer_is_none_and_never_an_error():
    assert stac.rtc_scene(GRD, get=lambda *a, **k: Resp(404)) is None
    stac._rtc_held.clear()

    def down(*a, **k):
        raise stac.requests.ConnectionError("nope")

    assert stac.rtc_scene(GRD, get=down) is None


def test_not_for_optical_demo_or_local_files():
    assert stac.rtc_scene({**GRD, "satellite": "sentinel-2"}, get=pytest.fail) is None
    assert stac.rtc_scene({**GRD, "demo": True}, get=pytest.fail) is None
    assert stac.rtc_scene({**GRD, "assets": {"vv": "/tmp/vv.tif"}}, get=pytest.fail) is None


def test_calibrated_power_reads_as_decibels_nodata_masked():
    raw = np.ma.masked_array(np.array([[1.0, 0.01, 0.0], [-32768.0, np.nan, 0.001]], "float32"),
                             mask=np.zeros((2, 3), bool))
    db = raster._power_to_decibels(raw)
    assert db[0, 0] == pytest.approx(0.0) and db[0, 1] == pytest.approx(-20.0)
    assert db[1, 2] == pytest.approx(-30.0)
    assert list(np.ma.getmaskarray(db).ravel()) == [False, False, True, True, True, False]


def test_the_render_uses_the_copy_when_every_pass_has_one(monkeypatch):
    seen = []

    def fake(req):
        seen.append(req)
        return {"meta": {"terrain_corrected": bool(req.get("_rtc"))}}

    monkeypatch.setattr(service, "_render", fake)
    monkeypatch.setattr(stac, "rtc_scene", lambda s, get=None: {**s, "rtc": True, "id": s["id"] + "_rtc"})
    got = service.render({"scene": GRD, "satellite": "sentinel-1"})
    assert got["meta"]["terrain_corrected"] and seen[0]["scene"]["rtc"]


def test_all_or_none_one_pass_without_a_copy_is_all_grd(monkeypatch):
    seen = []
    monkeypatch.setattr(service, "_render", lambda req: seen.append(req) or {"meta": {}})
    other = {**GRD, "id": GRD["id"].replace("050000", "060000")}
    monkeypatch.setattr(stac, "rtc_scene",
                        lambda s, get=None: {**s, "rtc": True} if s is GRD else None)
    service.render({"scenes": [GRD, other], "scene": GRD, "satellite": "sentinel-1"})
    assert seen[0]["_rtc"] is False
    assert not any(s.get("rtc") for s in seen[0]["scenes"])


def test_a_copy_that_will_not_read_falls_back_to_the_grd(monkeypatch):
    seen = []

    def fake(req):
        seen.append(req)
        if req.get("_rtc"):
            raise raster.BandReadError("signature rejected")
        return {"meta": {"terrain_corrected": False}}

    monkeypatch.setattr(service, "_render", fake)
    monkeypatch.setattr(stac, "rtc_scene", lambda s, get=None: {**s, "rtc": True})
    got = service.render({"scene": GRD, "satellite": "sentinel-1"})
    assert [bool(r.get("_rtc")) for r in seen] == [True, False]
    assert got["meta"]["terrain_corrected"] is False


def test_optical_is_left_alone(monkeypatch):
    monkeypatch.setattr(stac, "rtc_scene", lambda *a, **k: pytest.fail("looked up"))
    monkeypatch.setattr(service, "_render", lambda req: {"meta": {}})
    service.render({"scene": {**GRD, "satellite": "sentinel-2"}, "satellite": "sentinel-2"})
