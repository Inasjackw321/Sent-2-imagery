"""Radar speckle filtering: Lee and Refined Lee, in linear power.

Speckle is not noise added to a radar picture; it is the picture's own
interference. Every resolution cell holds many scatterers, their echoes add
up with random phases, and the brightness that comes back is the true
backscatter MULTIPLIED by a random factor. A field that is uniformly grassy
comes out as salt and pepper.

This app used to offer one remedy: a median filter, on decibels. It does
take the grain out, but it is blind to what it is smoothing. It rounds
every edge, it cannot tell a ship or a pylon (a few brilliant pixels that
are real) from a speckle peak (a few brilliant pixels that are not), and
it rubs the ships out of a harbour. That is the blurry, mushy look.

The Lee filter (Lee 1980) is the standard answer, and it works with the
noise model rather than against it. In each small window it compares how
much the brightness varies with how much speckle alone would make it vary.
Where the two match, the ground is uniform and the window's mean is the
best estimate, so the pixel takes the mean. Where it varies far more than
speckle can explain (an edge, a building, a ship), the pixel is left almost
as measured. Smooth where the ground is smooth, sharp where it is not.

Refined Lee (Lee 1981) fixes the one thing plain Lee gets wrong: at an edge
the square window straddles both sides, so it sees high variance and leaves
the edge pixels speckled. Refined Lee looks for the edge's direction first,
in a 7x7 window, and then takes its statistics from the half of the window
on the pixel's own side of it. Fields are smoothed right up to the hedge,
and the hedge stays a line.

All of it is done in LINEAR POWER, because the noise is multiplicative
there. The app keeps radar in decibels, so this converts, filters and
converts back.

How strong the speckle is comes from the number of looks: Sentinel-1 IW
GRDH has an equivalent number of looks (ENL) of about 4.4. Averaging
several passes, or sampling the ground coarser than 10 m, already averages
speckle, so the ENL rises and the filter smooths less to match. Nothing is
smoothed twice over.
"""

from __future__ import annotations

import numpy as np
from scipy import ndimage

# Sentinel-1 IW GRD high resolution: about 4.4 looks (ESA product spec).
GRD_ENL = 4.4
GRD_SPACING_M = 10.0

# The radar bands this filters: the measured polarisations, in decibels.
RADAR_BANDS = ("vv", "vh", "hh", "hv")

# The levels offered, by the number the page sends.
LEVELS = {
    0: "off",
    1: "lee",        # Lee, 5x5: light, keeps the most texture
    2: "refined",    # Refined Lee, 7x7: the standard choice
    3: "strong",     # Refined Lee twice: smoothest, for water and fields
}
LABELS = {
    "lee": "Lee 5×5",
    "refined": "Refined Lee 7×7",
    "strong": "Refined Lee ×2",
}


def enl_for(ground_res_m: float, passes: int = 1, enl: float = GRD_ENL) -> float:
    """The equivalent number of looks of the picture as it reaches the filter.

    Sampled coarser than the product's 10 m, each pixel already averages
    several, and each pass averaged in adds its own independent looks.
    """
    coarse = max(1.0, (float(ground_res_m) / GRD_SPACING_M) ** 2)
    return enl * coarse * max(1, int(passes))


# A pixel this many times brighter than its window is a hard target -- a
# ship, a pylon, a corner of a building -- not speckle: with 4.4 looks the
# chance of speckle alone reaching six times the mean is about one in ten
# thousand. Lee would still pull it some way towards the mean, dimming every
# ship in a harbour by a sixth; it is kept exactly as measured instead.
TARGET = 6.0


def _lee_weight(intensity, mean, var, cu2):
    """Lee's estimate from the local mean and variance.

    The variance speckle alone would produce at this mean is mean² · cu²,
    with cu² = 1 / ENL. Whatever variance is left over is the ground's own.
    The weight is the share of the measured variance that is the ground's:
    0 means it is all speckle, so take the mean; 1 means keep the pixel.
    """
    signal = (var - mean * mean * cu2) / (1.0 + cu2)
    np.maximum(signal, 0.0, out=signal)
    with np.errstate(invalid="ignore", divide="ignore"):
        weight = np.where(var > 0, signal / var, 0.0)
    np.clip(weight, 0.0, 1.0, out=weight)
    out = mean + weight * (intensity - mean)
    return np.where(intensity > TARGET * mean, intensity, out)


def lee(power: np.ndarray, size: int = 5, enl: float = GRD_ENL) -> np.ndarray:
    """The Lee filter on a square window, in linear power."""
    power = power.astype("float32", copy=False)
    mean = ndimage.uniform_filter(power, size=size, mode="reflect")
    sq = ndimage.uniform_filter(power * power, size=size, mode="reflect")
    var = np.maximum(sq - mean * mean, 0.0)
    return _lee_weight(power, mean, var, 1.0 / enl).astype("float32")


def _half_masks() -> list[np.ndarray]:
    """The eight half-windows of a 7x7 window, each including the centre line.

    In pairs, one for each side of the four edge directions:
        0/1  top / bottom           (an edge running across)
        2/3  left / right           (an edge running up and down)
        4/5  top-left / bottom-right (an edge along the / diagonal)
        6/7  top-right / bottom-left (an edge along the \\ diagonal)
    """
    i, j = np.mgrid[0:7, 0:7]
    shapes = [i <= 3, i >= 3, j <= 3, j >= 3, i + j <= 6, i + j >= 6, j >= i, j <= i]
    return [m.astype("float32") / m.sum() for m in shapes]


_MASKS = _half_masks()


def refined_lee(power: np.ndarray, enl: float = GRD_ENL) -> np.ndarray:
    """Refined Lee (Lee 1981): edge-aligned Lee on a 7x7 window, in linear power.

    1. Means of 3x3 blocks at nine places across the 7x7 window: the centre,
       and two pixels away in each of eight directions.
    2. The edge direction: whichever of the four lines through the centre
       (top-bottom, left-right, and the two diagonals) shows the largest
       difference between its two end blocks.
    3. The side: of those two end blocks, the one closer to the centre
       block is on the pixel's own side of the edge.
    4. Lee's estimate, with the mean and variance of that half-window only.
    """
    power = power.astype("float32", copy=False)
    h, w = power.shape
    block = ndimage.uniform_filter(power, size=3, mode="reflect")
    padded = np.pad(block, 2, mode="reflect")

    def at(dy: int, dx: int) -> np.ndarray:
        return padded[2 + dy:2 + dy + h, 2 + dx:2 + dx + w]

    centre = block
    # Each line: (block on one side, block on the other), and the masks for
    # the first side and the second.
    lines = [
        (at(-2, 0), at(2, 0), 0, 1),     # vertical difference -> edge across
        (at(0, -2), at(0, 2), 2, 3),     # horizontal difference
        (at(-2, -2), at(2, 2), 4, 5),    # top-left vs bottom-right
        (at(-2, 2), at(2, -2), 6, 7),    # top-right vs bottom-left
    ]
    strength = np.stack([np.abs(a - b) for a, b, _, _ in lines])
    strongest = np.argmax(strength, axis=0)
    choice = np.zeros((h, w), dtype="int8")
    for k, (a, b, first, second) in enumerate(lines):
        here = strongest == k
        near_first = np.abs(a - centre) <= np.abs(b - centre)
        choice[here & near_first] = first
        choice[here & ~near_first] = second

    mean = np.empty_like(power)
    var = np.empty_like(power)
    sq_power = power * power
    # One half-window at a time, kept only where it was chosen, so the peak
    # memory is a few images however many masks there are.
    for k, mask in enumerate(_MASKS):
        where = choice == k
        if not where.any():
            continue
        m = ndimage.correlate(power, mask, mode="reflect")
        s = ndimage.correlate(sq_power, mask, mode="reflect")
        mean[where] = m[where]
        var[where] = np.maximum(s[where] - m[where] * m[where], 0.0)
    return _lee_weight(power, mean, var, 1.0 / enl).astype("float32")


def filter_power(power: np.ndarray, level: str, enl: float = GRD_ENL) -> np.ndarray:
    """One band of linear power through the filter at `level`."""
    if level == "lee":
        return lee(power, 5, enl)
    if level == "refined":
        return refined_lee(power, enl)
    if level == "strong":
        # The second pass sees a picture already filtered once, so it is
        # told there are more looks: about what one 7x7 pass gives.
        once = refined_lee(power, enl)
        return refined_lee(once, enl * 4)
    return power


def level_of(value) -> str:
    """The page's number (0-3) to a level name; anything else is off."""
    try:
        return LEVELS.get(int(round(float(value))), "off")
    except (TypeError, ValueError):
        return "off"


def despeckle(bands: dict, level: str, enl: float = GRD_ENL) -> dict:
    """Filter every radar band of a stack, which is in decibels, masks kept.

    Pixels outside the swath are filled with the band's median before the
    filter runs, so a window at the swath's edge is not dragged towards the
    fill value, and then masked again as they were.
    """
    if level == "off":
        return bands
    out = dict(bands)
    for key, band in bands.items():
        if key not in RADAR_BANDS:
            continue
        mask = np.ma.getmaskarray(band)
        if mask.all():
            continue
        db = np.ma.filled(band, np.nan).astype("float32")
        fill = float(np.nanmedian(db[~mask])) if (~mask).any() else -20.0
        db = np.where(mask | ~np.isfinite(db), fill, db)
        power = np.power(10.0, db / 10.0, dtype="float32")
        smooth = filter_power(power, level, enl)
        back = 10.0 * np.log10(np.maximum(smooth, 1e-10))
        out[key] = np.ma.masked_array(back.astype("float32"), mask=mask)
    return out
