"""Radar speckle filtering: Lee and Refined Lee, in linear power.

What matters is what a person sees: uniform ground and water smooth, edges
still edges, and ships still ships. The median filter it replaces failed the
last one completely: on the scene below it took every ship out of the sea.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest
from scipy import ndimage

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend import despeckle, service  # noqa: E402

from tests.test_neural import demo_request  # noqa: E402

SHIPS = [(300, 50), (320, 120), (350, 300), (260, 200)]


def scene(seed=0):
    """Land above row 200, sea below, four ships on the sea, Sentinel-1 speckle."""
    rng = np.random.default_rng(seed)
    truth = np.full((400, 400), 0.02, np.float32)
    truth[:200] = 0.15
    for y, x in SHIPS:
        truth[y, x] = 20.0
    looks = despeckle.GRD_ENL
    noisy = truth * rng.gamma(looks, 1 / looks, size=truth.shape).astype(np.float32)
    return truth, noisy


def db(x):
    return 10 * np.log10(np.maximum(x, 1e-10))


def sea_spread(img):
    return float(db(img[230:250, 320:400]).std())


@pytest.mark.parametrize("level", ["lee", "refined", "strong"])
def test_uniform_ground_comes_out_smooth(level):
    _, noisy = scene()
    before = sea_spread(noisy)
    after = sea_spread(despeckle.filter_power(noisy, level))
    assert before > 2.0
    assert after < before / 4


def test_stronger_is_smoother():
    _, noisy = scene()
    assert (sea_spread(despeckle.filter_power(noisy, "strong"))
            < sea_spread(despeckle.filter_power(noisy, "refined")))


@pytest.mark.parametrize("level", ["lee", "refined", "strong"])
def test_ships_stay_ships(level):
    _, noisy = scene()
    out = despeckle.filter_power(noisy, level)
    for y, x in SHIPS:
        assert out[y, x] == pytest.approx(noisy[y, x])


def test_and_nothing_but_the_ships_is_kept_as_a_hard_target():
    _, noisy = scene()
    out = despeckle.filter_power(noisy, "refined")
    assert int((out == noisy).sum()) == len(SHIPS)


def test_the_median_it_replaces_rubbed_them_out():
    """Why this exists: the old Denoise, a median on decibels."""
    _, noisy = scene()
    median = 10 ** (ndimage.median_filter(db(noisy), 5) / 10)
    assert max(median[y, x] for y, x in SHIPS) < 1.0


def test_refined_lee_keeps_the_coast_sharper_than_plain_lee():
    truth, noisy = scene()
    # How far the land's brightness bleeds into the first rows of sea.
    bleed = lambda img: float(db(img[200:202, :]).mean() - db(truth[200:202, :]).mean())  # noqa: E731
    assert bleed(despeckle.refined_lee(noisy)) < bleed(despeckle.lee(noisy, 5))


def test_more_looks_means_less_smoothing():
    _, noisy = scene()
    light = despeckle.refined_lee(noisy, enl=despeckle.GRD_ENL * 16)
    assert sea_spread(light) > sea_spread(despeckle.refined_lee(noisy))


def test_looks_grow_with_coarser_pixels_and_more_passes():
    assert despeckle.enl_for(10) == pytest.approx(despeckle.GRD_ENL)
    assert despeckle.enl_for(20) == pytest.approx(despeckle.GRD_ENL * 4)
    assert despeckle.enl_for(10, passes=3) == pytest.approx(despeckle.GRD_ENL * 3)
    assert despeckle.enl_for(5) == pytest.approx(despeckle.GRD_ENL)


def test_levels_from_the_page():
    assert [despeckle.level_of(v) for v in (0, 1, 2, 3, "2", None, "x", 9)] == [
        "off", "lee", "refined", "strong", "refined", "off", "off", "off"]


def test_a_stack_in_decibels_keeps_its_mask_and_leaves_other_bands_alone():
    _, noisy = scene()
    mask = np.zeros(noisy.shape, bool)
    mask[:, :20] = True
    bands = {"vv": np.ma.masked_array(db(noisy), mask=mask),
             "vvvh": np.ma.masked_array(np.ones_like(noisy), mask=mask)}
    out = despeckle.despeckle(bands, "refined")
    assert (np.ma.getmaskarray(out["vv"]) == mask).all()
    assert out["vvvh"] is bands["vvvh"]
    assert float(out["vv"][230:250, 320:400].std()) < float(bands["vv"][230:250, 320:400].std()) / 4
    assert despeckle.despeckle(bands, "off") is bands


# ── Through the render ─────────────────────────────────────────

RADAR = {"id": "demo-s1-2024-06-01", "date": "2024-06-01", "demo": True,
         "satellite": "sentinel-1", "assets": {}, "polarisations": ["VV", "VH"]}


def radar_request(**extra):
    return demo_request(scene=RADAR, satellite="sentinel-1", preset="radar_color", **extra)


def test_the_render_filters_radar_when_asked_and_says_so():
    assert service.render(radar_request())["meta"]["enhancements"] == []
    meta = service.render(radar_request(speckle=2))["meta"]
    assert "speckle filter: Refined Lee 7×7" in meta["enhancements"]


def test_never_an_optical_picture():
    meta = service.render(demo_request(speckle=3))["meta"]
    assert not any("speckle" in step for step in meta["enhancements"])


def test_not_an_index_that_measures_the_speckle_itself():
    meta = service.render(radar_request(mode="index", index="radar_texture", speckle=2))["meta"]
    assert not any("speckle" in step for step in meta["enhancements"])
