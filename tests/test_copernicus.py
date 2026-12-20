"""Tests for the Sentinel-3 and Sentinel-5P layers.

These two cannot go through the imagery pipeline -- they are published as
NetCDF granules and it reads windows out of cloud-optimised GeoTIFFs -- so
they arrive as live WMS layers from EUMETSAT instead.

Which means they inherit the lightning layer's problem, and its answer. A
product whose name says "Sentinel-3" can perfectly well be a 2019
reprocessing, and drawn on a live map it is indistinguishable from today. So
liveness is decided by arithmetic on the timestamps the service itself
publishes, and these tests attack that: an archive named like the live
product, a layer with no time at all, a range that ended years ago.
"""

from __future__ import annotations

import datetime as dt
import time

import pytest

from backend import copernicus, mtg

NOW = dt.datetime(2026, 9, 11, 12, 0, tzinfo=dt.timezone.utc)
WMS = "http://www.opengis.net/wms"


def capabilities(*layers: str) -> str:
    return (f'<WMS_Capabilities xmlns="{WMS}"><Capability>'
            f'<Layer><Title>root</Title>{"".join(layers)}</Layer>'
            f"</Capability></WMS_Capabilities>")


def layer(name: str, *, title: str | None = None, extent: str | None = None) -> str:
    dim = (f'<Dimension name="time" units="ISO8601">{extent}</Dimension>'
           if extent is not None else "")
    return (f"<Layer><Name>{name}</Name><Title>{title or name}</Title>"
            f"{dim}</Layer>")


def iso(hours_ago: float) -> str:
    return (NOW - dt.timedelta(hours=hours_ago)).isoformat().replace("+00:00", "Z")


class TestWhichSatellite:
    def test_sentinel_3_by_any_of_its_instruments(self):
        for name in ("copernicus:sentinel-3_olci", "eo:OLCI_TrueColour",
                     "x:slstr_lst", "s3a_something"):
            assert copernicus.family_of(name, "") == "sentinel-3", name

    def test_sentinel_5p_by_its_instrument_too(self):
        for name in ("copernicus:sentinel-5p_no2", "x:TROPOMI_CH4", "s5p_co"):
            assert copernicus.family_of(name, "") == "sentinel-5p", name

    def test_the_title_is_read_as_well_as_the_name(self):
        assert copernicus.family_of("x:abc123", "Sentinel-3 OLCI") == "sentinel-3"

    def test_everything_else_belongs_to_neither(self):
        for name, title in [("mtg_fd:li_afa", "Accumulated Flash Area"),
                            ("copernicus:sst", "Sea Surface Temperature"),
                            ("x:sentinel-2_l2a", "Sentinel-2")]:
            assert copernicus.family_of(name, title) is None, name

    def test_sentinel_2_is_not_swept_in(self):
        # It has its own place in the imagery flow, where it can be searched
        # by date and rendered. Offering it here as well would be two
        # different answers to the same question.
        assert copernicus.family_of("x:sentinel-2_l2a", "Sentinel-2 L2A") is None


class TestLivenessIsNotAboutNames:
    def by_key(self, got):
        return {f["key"]: f for f in got["families"]}

    def test_a_current_layer_is_offered(self):
        got = copernicus.sort_layers(capabilities(
            layer("copernicus:s3_olci", title="Sentinel-3 OLCI",
                  extent=iso(4))), now=NOW)
        assert [e["id"] for e in self.by_key(got)["sentinel-3"]["layers"]] \
            == ["copernicus:s3_olci"]

    def test_a_reprocessing_named_like_the_live_product_is_refused(self):
        got = copernicus.sort_layers(capabilities(
            layer("copernicus:s3_olci", title="Sentinel-3 OLCI",
                  extent="2019-01-01T00:00:00Z/2019-12-31T00:00:00Z/P1D")), now=NOW)
        found = self.by_key(got)["sentinel-3"]
        assert found["layers"] == []
        assert found["stale"] == 1

    def test_a_layer_with_no_time_at_all_is_never_live(self):
        # No timestamp is not evidence of freshness.
        got = copernicus.sort_layers(
            capabilities(layer("copernicus:s3_olci", title="Sentinel-3")), now=NOW)
        assert self.by_key(got)["sentinel-3"]["layers"] == []

    def test_the_window_is_wider_than_the_lightning_layer(self):
        # These are polar orbiters: a given place is passed over every day or
        # two, so the newest frame is genuinely hours old when everything is
        # working. Six hours would call a healthy service stale.
        from backend import mtg
        assert copernicus.LIVE_WITHIN > mtg.LIVE_WITHIN

    def test_the_boundary_is_the_declared_window(self):
        hours = copernicus.LIVE_WITHIN.total_seconds() / 3600
        inside = copernicus.sort_layers(capabilities(
            layer("x:olci", extent=iso(hours - 1))), now=NOW)
        outside = copernicus.sort_layers(capabilities(
            layer("x:olci", extent=iso(hours + 1))), now=NOW)
        assert len(self.by_key(inside)["sentinel-3"]["layers"]) == 1
        assert len(self.by_key(outside)["sentinel-3"]["layers"]) == 0

    def test_a_group_layer_with_no_name_is_skipped(self):
        xml = (f'<WMS_Capabilities xmlns="{WMS}"><Capability><Layer>'
               f"<Title>Sentinel-3 products</Title>"
               f"{layer('x:olci', extent=iso(2))}"
               f"</Layer></Capability></WMS_Capabilities>")
        got = copernicus.sort_layers(xml, now=NOW)
        assert [e["id"] for e in self.by_key(got)["sentinel-3"]["layers"]] == ["x:olci"]

    def test_nothing_relevant_is_two_empty_families(self):
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:li_afa", extent=iso(1))), now=NOW)
        assert all(f["layers"] == [] for f in got["families"])

    def test_rubbish_is_refused_clearly(self):
        with pytest.raises(copernicus.CopernicusError, match="would not parse"):
            copernicus.sort_layers("<not xml")


class TestAWeekOfWholeEarth:
    """One instant is one orbit strip.

    A polar orbiter photographs a few hundred kilometres at a time. Asked for
    a single moment, the layer draws that one strip and nothing else, which on
    a world map reads as broken rather than as a satellite that has not been
    over the rest of the world yet. A whole day is every pass that day, and at
    three hundred metres that is the globe.

    A satellite that STARES has the opposite problem and the opposite answer,
    which is the class below this one.
    """

    def test_a_week_of_whole_days_is_offered(self):
        days = copernicus.days_offered(NOW)
        assert len(days) == copernicus.DAYS_OFFERED
        assert days == sorted(days)
        assert days[-1] == "2026-09-11"
        assert days[0] == "2026-09-05"

    def test_they_are_dates_rather_than_instants(self):
        # The whole point: a date spans a day's worth of passes. An instant
        # spans one.
        for day in copernicus.days_offered(NOW):
            assert len(day) == 10 and day.count("-") == 2

    def test_the_week_ends_at_the_newest_frame_not_at_the_clock(self):
        # A service that is two days behind should offer the two days before
        # that, not seven days ending today with two of them empty.
        days = copernicus.days_offered(NOW - dt.timedelta(days=2))
        assert days[-1] == "2026-09-09"

    def test_no_frames_means_no_days(self):
        assert copernicus.days_offered(None) == []

    def test_every_live_layer_carries_its_week(self):
        got = copernicus.sort_layers(capabilities(
            layer("x:olci", title="Sentinel-3 OLCI", extent=iso(3))), now=NOW)
        entry = [f for f in got["families"] if f["key"] == "sentinel-3"][0]["layers"][0]
        assert len(entry["frames"]) == copernicus.DAYS_OFFERED

    def test_the_frames_are_in_order_with_the_newest_last(self):
        # The panel reads the last one as "live" and scrubs backwards from it,
        # so the order is not cosmetic.
        for family in copernicus.demo()["families"]:
            for entry in family["layers"]:
                stamps = [f["time"] for f in entry["frames"]]
                assert stamps == sorted(stamps), entry["id"]

    def test_a_day_is_asked_for_as_the_range_that_covers_it(self):
        # A bare date is midnight exactly on some servers, which is one
        # instant, which is one strip.
        got = copernicus.sort_layers(capabilities(
            layer("x:olci", title="Sentinel-3 OLCI", extent=iso(3))), now=NOW)
        entry = [f for f in got["families"] if f["key"] == "sentinel-3"][0]["layers"][0]
        assert entry["frames"][-1]["time"] == (
            "2026-09-11T00:00:00Z/2026-09-11T23:59:59Z")

    def test_the_demo_carries_them_too(self):
        for family in copernicus.demo()["families"]:
            if not family.get("spans_days"):
                continue
            for entry in family["layers"]:
                assert len(entry["frames"]) == copernicus.DAYS_OFFERED, family["key"]

    def test_nothing_offers_a_week_composited_into_one_picture(self):
        """There used to be one, and it was the default.

        A whole day of a polar orbiter's passes is already the whole globe, so
        seven of them added no coverage -- only a mode in which the picture was
        of no particular day, which is the opposite of what a live layer is
        for. Asked for: always live.
        """
        for family in copernicus.demo()["families"]:
            for entry in family["layers"]:
                assert "whole_week" not in entry, entry["id"]

    def test_a_geostationary_satellite_is_offered_no_days(self):
        # It photographs the whole disc every ten minutes, so one frame is
        # already the whole picture. Compositing a day of them would blend a
        # hundred and forty frames of a moving sky into mud.
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:rgb_truecolour", title="MTG FCI True Colour",
                  extent=iso(0.5))), now=NOW)
        entry = [f for f in got["families"] if f["key"] == "mtg"][0]["layers"][0]
        assert all("/" not in frame["time"] for frame in entry["frames"])

    def test_the_demo_agrees_with_that(self):
        # Otherwise the offline build animates something the live one never
        # does, which is the kind of difference nobody finds until a
        # screenshot from the demo is used to explain the real thing.
        for family in copernicus.demo()["families"]:
            if family.get("spans_days"):
                continue
            for entry in family["layers"]:
                assert all("/" not in f["time"] for f in entry["frames"])


class TestTheAnswer:
    def test_the_time_handed_to_wms_ends_in_z(self):
        got = copernicus.sort_layers(capabilities(
            layer("x:olci", extent="2026-09-11T08:00:00+00:00")), now=NOW)
        entry = [f for f in got["families"]
                 if f["key"] == "sentinel-3"][0]["layers"][0]
        assert entry["time_default"].endswith("Z")

    def test_every_family_carries_what_the_panel_draws(self):
        for family in copernicus.demo()["families"]:
            assert set(family) >= {"key", "short", "label", "colour",
                                   "resolution", "about", "layers", "stale"}
            assert family["colour"].startswith("#")

    def test_the_demo_is_the_shape_of_a_live_answer(self):
        got = copernicus.demo()
        assert set(got) >= {"families", "wms", "attribution", "live_within_hours"}
        for family in got["families"]:
            for entry in family["layers"]:
                assert set(entry) >= {"id", "title", "time_default", "live"}
                assert entry["live"] is True

    def test_meteosat_leads_the_panel(self):
        """The picture people mean by "the satellite".

        It is the only one here that updates while you watch and the only one
        that can be played as an animation, so it is what the panel opens on
        and the rest sit below it. Asked for.
        """
        assert copernicus.FAMILIES[0]["key"] == "mtg"
        assert copernicus.demo()["families"][0]["key"] == "mtg"

    def test_and_it_opens_on_its_fire_temperature(self):
        # It opened on true colour until the Fire Temperature RGB was asked to
        # be pinned; not, either way, on whichever product sorts first.
        layers = copernicus.demo()["families"][0]["layers"]
        assert "firetemperature" in layers[0]["id"]
        # True colour is still the first of the rest.
        assert "truecolour" in layers[1]["id"]

    def test_leading_the_panel_takes_no_layer_from_anyone(self):
        # FAMILIES order is also match order, so putting Meteosat first could
        # in principle have it claim a layer another family was matching.
        for name in ("s5p_no2", "sentinel-3 olci", "metop_avhrr", "tropomi_ch4"):
            assert copernicus.family_of(name, name) != "mtg", name

    def test_the_demo_covers_both_satellites(self):
        # Otherwise the build with no network only ever draws one of them.
        got = {f["key"]: f for f in copernicus.demo()["families"]}
        assert got["sentinel-3"]["layers"]
        assert got["sentinel-5p"]["layers"]

    def test_nothing_here_is_also_in_the_imagery_flow(self):
        # This is the rule that matters, rather than the exact list: anything
        # you can draw a box around and pick a date for belongs there, and
        # offering it here as well would be two different answers to the same
        # question. Sentinel-1, Sentinel-2 and Landsat are all in that flow.
        from backend import config
        keys = {f["key"] for f in copernicus.FAMILIES}
        assert not (keys & set(config.SATELLITES))

    def test_every_family_says_how_its_orbit_behaves(self):
        # Both of these change what the panel offers and what counts as live,
        # and a family that forgot to say would silently get the polar
        # orbiter's answers.
        for family in copernicus.FAMILIES:
            assert isinstance(family["spans_days"], bool), family["key"]
            assert copernicus.live_within(family) > dt.timedelta(0)

    def test_a_geostationary_family_is_held_to_a_tighter_clock(self):
        # A satellite publishing every ten minutes is broken long before a
        # polar orbiter's day and a half is up.
        by_key = {f["key"]: f for f in copernicus.FAMILIES}
        assert copernicus.live_within(by_key["mtg"]) < copernicus.LIVE_WITHIN
        assert copernicus.live_within(by_key["sentinel-3"]) == copernicus.LIVE_WITHIN

    def test_the_lightning_layer_is_not_offered_twice(self):
        # It flies on Meteosat, so every pattern broad enough to catch
        # Meteosat's pictures also catches it -- and it already has its own
        # panel, its own freshness rule and its own way of drawing.
        for name, title in [("mtg_fd:li_afa", "Accumulated Flash Area"),
                            ("mtg_fd:li_aff", "Accumulated Flash Fraction"),
                            ("x:lightning_density", "Lightning"),
                            ("msg_fes:li_flash", "SEVIRI flash")]:
            assert copernicus.family_of(name, title) is None, name

    def test_but_meteosat_pictures_still_are(self):
        # The exclusion has to be narrow enough to leave the imagery behind.
        for name, title in [("mtg_fd:rgb_truecolour", "MTG FCI True Colour"),
                            ("msg_fes:rgb_naturalcolour", "MSG SEVIRI Natural"),
                            ("x:meteosat_ir108", "Meteosat infrared")]:
            assert copernicus.family_of(name, title) == "mtg", name

    def test_metop_is_found_by_each_of_its_instruments(self):
        for name in ("metop:avhrr_ndvi", "x:ASCAT_winds", "eo:iasi_ozone",
                     "metop-b_something"):
            assert copernicus.family_of(name, "") == "metop", name


class TestTheShortlist:
    """Four satellites with every product each is forty buttons.

    EUMETSAT serves a dozen or more products per spacecraft and the panel
    listed all of them, so the four or five anybody actually opens were buried
    among thirty-odd they never will. Nothing is taken away -- the rest are one
    button behind "all products" -- but what opens with the panel is now a
    handful rather than a catalogue.
    """

    def olci(self, *names: str) -> list[dict]:
        got = copernicus.sort_layers(capabilities(
            *[layer(f"x:{n}", title=f"Sentinel-3 OLCI {n}", extent=iso(3))
              for n in names]), now=NOW)
        return [f for f in got["families"]
                if f["key"] == "sentinel-3"][0]["layers"]

    def everyday(self, layers: list[dict]) -> list[str]:
        return [e["id"] for e in layers if e["everyday"]]

    def test_the_products_worth_opening_are_marked(self):
        got = self.olci("truecolour", "lst")
        assert self.everyday(got) == ["x:truecolour", "x:lst"]

    def test_and_they_come_out_in_the_order_they_are_wanted_in(self):
        # Not alphabetical. The first one is what the panel opens on, so
        # alphabetical order would be choosing what anyone looks at first by
        # the spelling of its filename.
        got = self.olci("lst", "truecolour")
        assert [e["id"] for e in got] == ["x:truecolour", "x:lst"]

    def test_and_the_rest_are_not(self):
        got = self.olci("truecolour", "aot_uncertainty_flags")
        assert self.everyday(got) == ["x:truecolour"]

    def test_a_long_shortlist_is_still_short(self):
        # The complaint is the length of the list, so matching more words
        # cannot be allowed to give the list back.
        many = ["truecolour", "natural", "lst", "chlorophyll", "fire", "frp",
                "true_colour"]
        got = self.olci(*many)
        assert len(many) > copernicus.MOST_EVERYDAY
        assert len(self.everyday(got)) == copernicus.MOST_EVERYDAY

    def test_nothing_is_dropped_from_the_catalogue(self):
        # Marked, not filtered. The panel's "all products" button has to have
        # something to show.
        got = self.olci("truecolour", "aot_uncertainty_flags", "whatever_else")
        assert len(got) == 3

    def test_a_family_that_matched_nothing_still_offers_something(self):
        """EUMETSAT renames things.

        A shortlist that went empty would leave the satellite with no products
        at all until someone shipped a new pattern, which is a worse list than
        the long one this is shortening.
        """
        got = self.olci("zzz_one", "zzz_two")
        assert self.everyday(got) == ["x:zzz_one", "x:zzz_two"]

    def test_and_not_more_than_a_handful_of_them_either(self):
        got = self.olci(*[f"zzz_{n}" for n in range(9)])
        assert len(self.everyday(got)) == copernicus.MOST_EVERYDAY

    def test_every_family_has_words_to_shortlist_by(self):
        # A family missing from the table would fall through to the "nothing
        # matched" rule on every catalogue, which is alphabetical order
        # pretending to be a choice.
        for family in copernicus.FAMILIES:
            assert copernicus.EVERYDAY.get(family["key"]), family["key"]

    def test_the_words_pick_out_what_each_satellite_is_for(self):
        # Spot-checked against what each of these is actually opened for, so a
        # table edited to something plausible but wrong is caught.
        for key, name in [("sentinel-5p", "s5p_no2_tropospheric"),
                          ("sentinel-5p", "tropomi_methane_ch4"),
                          ("sentinel-3", "s3_olci_truecolour"),
                          ("sentinel-3", "slstr_lst_day"),
                          ("mtg", "mtg_fd_rgb_truecolour"),
                          ("metop", "metop_ascat_winds")]:
            assert copernicus.is_everyday(key, name, name), name

    def test_and_leave_out_what_they_are_not(self):
        for key, name in [("sentinel-5p", "s5p_qa_value"),
                          ("sentinel-3", "olci_ogvi_uncertainty"),
                          ("mtg", "fci_solar_zenith_angle"),
                          ("metop", "iasi_channel_radiance_0421")]:
            assert not copernicus.is_everyday(key, name, name), name

    def meteosat(self, *pairs: tuple[str, str]) -> list[dict]:
        got = copernicus.sort_layers(capabilities(
            *[layer(name, title=title, extent=iso(0.2)) for name, title in pairs]),
            now=NOW)
        return [f for f in got["families"] if f["key"] == "mtg"][0]["layers"]

    def test_meteosat_fire_temperature_is_pinned_and_first(self):
        got = self.meteosat(("mtg_fd:rgb_truecolour", "MTG FCI True Colour RGB"),
                            ("mtg_fd:rgb_firetemperature", "MTG FCI Fire Temperature RGB"))
        assert [e["id"] for e in got if e["pinned"]] == ["mtg_fd:rgb_firetemperature"]
        assert got[0]["id"] == "mtg_fd:rgb_firetemperature"

    def test_the_newer_imager_wins_the_pin(self):
        got = self.meteosat(
            ("msg_fes:rgb_firetemperature", "MSG SEVIRI Fire Temperature RGB"),
            ("mtg_fd:rgb_firetemperature", "MTG FCI Fire Temperature RGB"))
        assert [e["id"] for e in got if e["pinned"]] == ["mtg_fd:rgb_firetemperature"]

    def test_the_pin_survives_a_full_shortlist(self):
        # Five everyday products already; the pinned one is still on the list
        # rather than the sixth to be cut.
        everyday = [(f"mtg_fd:{w}", f"MTG FCI {w}") for w in
                    ("truecolour", "natural", "ir108", "water_vapour", "dust")]
        got = self.meteosat(*everyday,
                            ("mtg_fd:rgb_firetemperature", "MTG FCI Fire Temperature RGB"))
        pin = [e for e in got if e["pinned"]]
        assert pin and pin[0]["everyday"]
        assert len([e for e in got if e["everyday"]]) == copernicus.MOST_EVERYDAY

    def test_by_its_title_when_the_name_says_nothing(self):
        got = self.meteosat(("mtg_fd:product_17", "MTG FCI Fire Temperature RGB"))
        assert got[0]["pinned"]

    def test_with_no_fire_product_nothing_is_pinned(self):
        got = self.meteosat(("mtg_fd:rgb_truecolour", "MTG FCI True Colour RGB"))
        assert not any(e["pinned"] for e in got)

    def test_the_demo_carries_the_pinned_product_too(self):
        mtg = [f for f in copernicus.demo()["families"] if f["key"] == "mtg"][0]
        assert [e["id"] for e in mtg["layers"] if e["pinned"]] == [
            "mtg_fd:rgb_firetemperature"]

    def test_the_demo_is_shortlisted_the_same_way(self):
        # Otherwise the offline build opens with every product and the live one
        # does not, which is the difference nobody notices until a screenshot
        # from one is used to explain the other.
        for family in copernicus.demo()["families"]:
            for entry in family["layers"]:
                assert isinstance(entry["everyday"], bool), entry["id"]

    def test_the_demo_opens_on_something(self):
        for family in copernicus.demo()["families"]:
            assert any(e["everyday"] for e in family["layers"]), family["key"]


class TestASatelliteThatStares:
    """Meteosat's history is hours, not days, and it can be played.

    A polar orbiter's consecutive frames are two different strips of the
    planet a day apart; played as a loop that is a slideshow. A geostationary
    satellite's consecutive frames are the same view ten minutes apart, which
    is the one thing here that is honestly an animation -- so it is the one
    thing here that offers instants rather than whole days.
    """

    def disc(self, extent=None, **kw):
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:rgb_truecolour", title="MTG FCI True Colour",
                  extent=extent if extent is not None else iso(0.5))),
            now=NOW, **kw)
        return [f for f in got["families"] if f["key"] == "mtg"][0]["layers"][0]

    def test_it_offers_instants_a_few_minutes_apart(self):
        got = self.disc()
        assert len(got["frames"]) == copernicus.FRAMES_OFFERED
        assert got["frames"][-1]["time"] == "2026-09-11T11:30:00Z"
        assert got["frames"][-2]["time"] == "2026-09-11T11:20:00Z"

    def test_the_cadence_the_service_declares_is_the_one_used(self):
        # Assuming ten minutes where EUMETSAT said fifteen would animate
        # frames that do not exist, and every other one would come back blank.
        got = self.disc(extent=f"{iso(6)}/{iso(0.5)}/PT15M")
        assert got["step_minutes"] == 15
        assert got["frames"][-1]["time"] == "2026-09-11T11:30:00Z"
        assert got["frames"][-2]["time"] == "2026-09-11T11:15:00Z"

    def test_and_the_family_s_own_is_only_a_fallback(self):
        # A bare list of instants declares no period at all, which is common.
        assert self.disc()["step_minutes"] == \
            copernicus.ASSUMED_STEP_MINUTES["mtg"]

    def test_a_satellite_that_flies_over_still_gets_whole_days(self):
        got = copernicus.sort_layers(capabilities(
            layer("x:olci", title="Sentinel-3 OLCI",
                  extent=f"{iso(60)}/{iso(3)}/PT10M")), now=NOW)
        entry = [f for f in got["families"]
                 if f["key"] == "sentinel-3"][0]["layers"][0]
        # Even where the service declares a ten-minute cadence: one instant of
        # a polar orbiter is one orbit strip whatever the catalogue offers.
        assert len(entry["frames"]) == copernicus.DAYS_OFFERED
        assert "/" in entry["frames"][-1]["time"]

    def test_only_the_staring_one_says_it_animates(self):
        # On the LIVE path, not only the demo's. The demo builds the flag from
        # its own argument, so a demo-only check passes with sort_layers
        # setting every layer to animate -- measured: that mutation survived
        # this class until this test read the live answer.
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:rgb_truecolour", title="MTG FCI True Colour",
                  extent=iso(0.5)),
            layer("x:olci_truecolour", title="Sentinel-3 OLCI true colour",
                  extent=iso(3)),
            layer("x:s5p_no2", title="Sentinel-5P NO2", extent=iso(3)),
            layer("x:metop_avhrr", title="Metop AVHRR", extent=iso(3))), now=NOW)
        seen = {f["key"]: f["layers"][0]["animates"] for f in got["families"]
                if f["layers"]}
        assert seen == {"mtg": True, "sentinel-3": False,
                        "sentinel-5p": False, "metop": False}

    def test_and_the_demo_says_the_same(self):
        for family in copernicus.demo()["families"]:
            for entry in family["layers"]:
                assert entry["animates"] is (family["key"] == "mtg"), entry["id"]

    def test_the_frames_are_labelled_by_the_clock(self):
        assert self.disc()["frames"][-1]["label"] == "11:30"

    def test_and_a_day_s_frames_by_the_date(self):
        got = copernicus.demo()["families"][1]["layers"][0]
        assert len(got["frames"][-1]["label"]) == 10

    def test_every_frame_carries_the_day_it_is_on(self):
        # The bar shows a date beside the clock, and four hours back from
        # half past midnight is yesterday.
        for frame in self.disc()["frames"]:
            assert len(frame["at"]) == 10 and frame["at"].count("-") == 2

    def test_a_layer_with_no_time_at_all_offers_no_frames(self):
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:rgb_truecolour", title="MTG FCI")), now=NOW)
        assert all(f["layers"] == [] for f in got["families"])
        assert copernicus.frames_for(copernicus.FAMILIES[0], None, None) == []


class TestReadingACadence:
    """The third term of a WMS time interval, which is where a service that
    publishes on a cadence writes that cadence down."""

    def test_minutes(self):
        assert mtg.period_of("2026-09-01T00:00:00Z/2026-09-11T11:30:00Z/PT10M") \
            == dt.timedelta(minutes=10)

    def test_hours_and_days(self):
        assert mtg.period_of("a/b/PT3H") == dt.timedelta(hours=3)
        assert mtg.period_of("a/b/P1D") == dt.timedelta(days=1)

    def test_a_mixture(self):
        assert mtg.period_of("a/b/P1DT2H30M") == dt.timedelta(days=1, hours=2,
                                                              minutes=30)

    def test_the_finest_of_several_wins(self):
        # An archive at a frame a day beside a live interval at one every ten
        # minutes is a common shape, and the live one is what is animated.
        assert mtg.period_of("a/b/P1D,c/d/PT10M") == dt.timedelta(minutes=10)

    def test_a_bare_list_of_instants_declares_no_cadence(self):
        assert mtg.period_of(f"{iso(1)},{iso(2)}") is None

    def test_nor_does_an_interval_without_one(self):
        assert mtg.period_of(f"{iso(9)}/{iso(1)}") is None

    def test_nothing_is_not_a_cadence(self):
        assert mtg.period_of("") is None
        assert mtg.period_of("rubbish") is None

    def test_a_zero_period_is_refused(self):
        # It would divide the animation into an infinite number of frames all
        # at the same instant.
        assert mtg.period_of("a/b/PT0M") is None

    def test_years_and_months_are_not_read_as_something_else(self):
        # P1Y is not a fixed number of seconds. Reading it as one day, or as
        # one minute, would be worse than not reading it.
        assert mtg.period_of("a/b/P1Y") is None
        assert mtg.period_of("a/b/P3M") is None


class TestHoldingTheTiles:
    """Eight hours of a ten-minute satellite, fetched once.

    The browser used to ask EUMETSAT for these directly, which meant every
    loop and every viewer re-downloaded the same forty-eight frames. It also
    meant every frame was cross-origin -- and a cross-origin image taints a
    canvas, so the exported picture and the recorded video could not read
    their own pixels back. One hop fixes both.
    """

    def setup_method(self):
        copernicus.forget_tiles()

    teardown_method = setup_method

    def test_a_tile_is_kept_and_found_again(self):
        copernicus.keep_tile("k", b"png", "image/png")
        assert copernicus.cached_tile("k") == (b"png", "image/png")

    def test_a_tile_nobody_kept_is_not_invented(self):
        assert copernicus.cached_tile("k") is None

    def test_the_same_request_written_differently_is_one_tile(self):
        # Leaflet spells these one way and a hand-written URL another, and WMS
        # does not care -- so two spellings of one picture must not become two
        # entries, or the cache holds every tile twice.
        one = copernicus.tile_params({"LAYERS": "x", "BBOX": "1,2,3,4"})
        two = copernicus.tile_params({"layers": "x", "bbox": "1,2,3,4"})
        assert copernicus.tile_key(one) == copernicus.tile_key(two)

    def test_and_so_is_the_same_request_in_a_different_order(self):
        one = copernicus.tile_key({"a": "1", "b": "2"})
        two = copernicus.tile_key({"b": "2", "a": "1"})
        assert one == two

    def test_a_different_time_is_a_different_tile(self):
        # The whole point of the cache is that frames differ by time.
        one = copernicus.tile_key(copernicus.tile_params(
            {"layers": "x", "time": "2026-09-20T18:00:00Z"}))
        two = copernicus.tile_key(copernicus.tile_params(
            {"layers": "x", "time": "2026-09-20T17:50:00Z"}))
        assert one != two

    def test_only_the_parameters_wms_knows_are_forwarded(self):
        """This endpoint sends requests to somebody else's server on behalf of
        whoever calls it, so what it forwards is an allow-list."""
        got = copernicus.tile_params({
            "layers": "x", "bbox": "1,2,3,4", "time": "t",
            "callback": "evil", "authorization": "secret", "": "x"})
        assert set(got) == {"layers", "bbox", "time"}

    def test_an_old_tile_is_let_go(self):
        copernicus.keep_tile("k", b"png", "image/png", now=0)
        assert copernicus.cached_tile("k", now=copernicus.TILE_CACHE_SECONDS + 1) \
            is None

    def test_a_fresh_one_is_not(self):
        copernicus.keep_tile("k", b"png", "image/png", now=0)
        assert copernicus.cached_tile("k", now=copernicus.TILE_CACHE_SECONDS - 1) \
            is not None

    def test_the_cache_is_bounded(self):
        big = b"x" * (copernicus.TILE_CACHE_BYTES // 4)
        for n in range(8):
            copernicus.keep_tile(f"k{n}", big, "image/png")
        held = copernicus.tiles_held()
        assert held["bytes"] <= copernicus.TILE_CACHE_BYTES
        assert held["tiles"] < 8

    def test_and_it_drops_what_nobody_has_asked_for(self):
        # Least recently USED, not least recently stored: the frames being
        # looped over have to survive a walk over some other view.
        big = b"x" * (copernicus.TILE_CACHE_BYTES // 3)
        copernicus.keep_tile("keep", big, "image/png")
        copernicus.keep_tile("b", big, "image/png")
        copernicus.cached_tile("keep")          # used, so it goes to the back
        copernicus.keep_tile("c", big, "image/png")
        copernicus.keep_tile("d", big, "image/png")
        assert copernicus.cached_tile("keep") is not None
        assert copernicus.cached_tile("b") is None

    def test_a_tile_bigger_than_the_whole_cache_is_not_held(self):
        # Held, it would evict everything and then not fit.
        copernicus.keep_tile("small", b"png", "image/png")
        copernicus.keep_tile("huge", b"x" * (copernicus.TILE_CACHE_BYTES + 1),
                             "image/png")
        assert copernicus.cached_tile("huge") is None
        assert copernicus.cached_tile("small") is not None

    def test_a_request_naming_no_layer_is_refused(self):
        with pytest.raises(copernicus.CopernicusError, match="name a layer"):
            copernicus.tile({"bbox": "1,2,3,4"})

    def test_the_browser_is_pointed_at_this_app_rather_than_at_eumetsat(self):
        """The load-bearing one.

        A tile from another origin taints any canvas it is drawn into, and a
        tainted canvas will not hand its pixels back -- so the picture export
        and the video both stop working the moment this points elsewhere.
        """
        assert copernicus.demo()["wms"].startswith("/api/")
        assert not copernicus.demo()["wms"].startswith("http")


class TestFetchingATile:
    """The hop itself, against a stand-in for EUMETSAT."""

    def setup_method(self):
        copernicus.forget_tiles()

    teardown_method = setup_method

    class Answer:
        def __init__(self, body=b"PNGDATA", kind="image/png", code=200):
            self.content = body
            self.status_code = code
            self.headers = {"Content-Type": kind}
            self.ok = code == 200

    def test_a_tile_is_fetched_and_then_remembered(self, monkeypatch):
        asked = []

        def once(url, params=None, **kw):
            asked.append(params)
            return self.Answer()

        monkeypatch.setattr(copernicus._session, "get", once)
        first = copernicus.tile({"layers": "x", "bbox": "1,2,3,4"})
        second = copernicus.tile({"layers": "x", "bbox": "1,2,3,4"})
        assert first == (b"PNGDATA", "image/png", False)
        assert second == (b"PNGDATA", "image/png", True)
        assert len(asked) == 1, "the second ask went back out to EUMETSAT"

    def test_what_is_forwarded_is_what_was_asked_for(self, monkeypatch):
        seen = {}
        monkeypatch.setattr(copernicus._session, "get",
                            lambda url, params=None, **kw: (
                                seen.update(params or {}), self.Answer())[1])
        copernicus.tile({"LAYERS": "x", "TIME": "t", "nonsense": "no"})
        assert seen == {"layers": "x", "time": "t"}

    def test_an_error_page_is_not_cached_as_a_tile(self, monkeypatch):
        # A WMS answers an error as XML with a 200. Held, that would be a
        # broken tile served for twelve hours.
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: self.Answer(b"<error/>", "text/xml"))
        with pytest.raises(copernicus.CopernicusError, match="rather than an image"):
            copernicus.tile({"layers": "x"})
        assert copernicus.tiles_held()["tiles"] == 0

    def test_a_refusal_is_said_rather_than_drawn(self, monkeypatch):
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: self.Answer(code=503))
        with pytest.raises(copernicus.CopernicusError, match="503"):
            copernicus.tile({"layers": "x"})

    def test_and_so_is_a_service_that_cannot_be_reached(self, monkeypatch):
        def refuse(*a, **kw):
            raise copernicus.requests.RequestException("no route")

        monkeypatch.setattr(copernicus._session, "get", refuse)
        with pytest.raises(copernicus.CopernicusError, match="could not be reached"):
            copernicus.tile({"layers": "x"})


class TestNotAskingFortyTimesOver:
    """What happens when EUMETSAT stops answering.

    One playable loop is tens of tiles, all in flight together against one
    host. When that host goes quiet, every one of them used to sit for forty
    seconds and then fail separately, and each failure wrote its own
    three-line requests exception to the log -- a wall of identical text in
    which the one fact was no easier to find than it would have been in
    silence, and which buried anything else that failed in the same minute.

    So a run of failures is remembered for a few seconds and the rest are
    refused immediately with the same reason. A run, not one: a single stale
    connection used to switch every tile off for twenty seconds while
    EUMETSAT was answering perfectly well -- the blank map on Windows.
    """

    @staticmethod
    def trip(get):
        """Fail enough times in a row to trip the breaker."""
        for n in range(copernicus.TILE_TRIP_AFTER):
            with pytest.raises(copernicus.CopernicusError):
                copernicus.tile({"layers": "trip", "bbox": f"t{n}"})

    def setup_method(self):
        copernicus.forget_tiles()

    teardown_method = setup_method

    class Answer:
        def __init__(self, body=b"PNGDATA", kind="image/png", code=200):
            self.content = body
            self.status_code = code
            self.headers = {"Content-Type": kind}
            self.ok = code == 200

    @staticmethod
    def _unreachable(count):
        def refuse(*a, **kw):
            count.append(1)
            raise copernicus.requests.RequestException("Read timed out")
        return refuse

    def test_a_host_that_is_not_answering_is_asked_once(self, monkeypatch):
        tries = []
        monkeypatch.setattr(copernicus._session, "get", self._unreachable(tries))
        for n in range(12):
            with pytest.raises(copernicus.CopernicusError):
                copernicus.tile({"layers": "x", "bbox": f"{n}"})
        assert len(tries) == copernicus.TILE_TRIP_AFTER

    def test_one_failure_is_not_an_outage(self, monkeypatch):
        tries = []
        monkeypatch.setattr(copernicus._session, "get", self._unreachable(tries))
        with pytest.raises(copernicus.CopernicusError):
            copernicus.tile({"layers": "x", "bbox": "one"})
        assert copernicus.sulking() == ""
        # And the next tile is asked for, not refused.
        monkeypatch.setattr(copernicus._session, "get", lambda *a, **kw: self.Answer())
        assert copernicus.tile({"layers": "x", "bbox": "two"})[0] == b"PNGDATA"

    def test_a_success_ends_the_run(self, monkeypatch):
        for _ in range(copernicus.TILE_TRIP_AFTER - 1):
            monkeypatch.setattr(copernicus._session, "get", self._unreachable([]))
            with pytest.raises(copernicus.CopernicusError):
                copernicus.tile({"layers": "x", "bbox": str(time.time_ns())})
            monkeypatch.setattr(copernicus._session, "get", lambda *a, **kw: self.Answer())
            copernicus.tile({"layers": "x", "bbox": str(time.time_ns())})
        assert copernicus.sulking() == ""

    def test_the_refusal_still_says_why(self, monkeypatch):
        tries = []
        monkeypatch.setattr(copernicus._session, "get", self._unreachable(tries))
        self.trip(copernicus._session.get)
        with pytest.raises(copernicus.CopernicusError, match="Read timed out"):
            copernicus.tile({"layers": "y"})
        assert len(tries) == copernicus.TILE_TRIP_AFTER

    def test_the_reason_is_a_sentence_rather_than_a_stack(self, monkeypatch):
        def refuse(*a, **kw):
            raise copernicus.requests.ConnectionError(
                "HTTPSConnectionPool(host='view.eumetsat.int', port=443): "
                "Max retries exceeded with url: /geoserver/wms?service=WMS "
                "(Caused by ReadTimeoutError('Read timed out. (read "
                "timeout=12)'))")

        monkeypatch.setattr(copernicus._session, "get", refuse)
        with pytest.raises(copernicus.CopernicusError) as caught:
            copernicus.tile({"layers": "x"})
        assert "HTTPSConnectionPool" not in str(caught.value)
        assert len(str(caught.value)) < 120

    def test_a_tile_already_held_is_still_served_while_the_host_is_quiet(
            self, monkeypatch):
        """The cache is most of the point of the breaker not covering it: an
        hour of frames already fetched should keep playing."""
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: self.Answer())
        copernicus.tile({"layers": "x", "bbox": "held"})
        monkeypatch.setattr(copernicus._session, "get", self._unreachable([]))
        self.trip(copernicus._session.get)
        assert copernicus.sulking()
        assert copernicus.tile({"layers": "x", "bbox": "held"})[2] is True

    def test_it_stops_sulking_after_a_few_seconds(self, monkeypatch):
        tries = []
        monkeypatch.setattr(copernicus._session, "get", self._unreachable(tries))
        self.trip(copernicus._session.get)
        assert copernicus.sulking()
        later = time.time() + copernicus.TILE_SULK_SECONDS + 1
        assert copernicus.sulking(later) == ""

    def test_a_slow_whole_area_picture_is_not_an_outage(self, monkeypatch):
        """Old frames of a long area loop come from EUMETSAT's archive and can
        take longer than the timeout. That is the host answering slowly, not
        the host gone: the rest of the loop must still be asked for."""
        tries = []

        def slow(*a, **kw):
            tries.append(1)
            raise copernicus.requests.ReadTimeout("Read timed out. (read timeout=30)")

        monkeypatch.setattr(copernicus._session, "get", slow)
        for n in range(8):
            with pytest.raises(copernicus.CopernicusError, match="timed out"):
                copernicus.tile({"layers": "x", "bbox": str(n), "width": "768", "height": "512"})
        assert len(tries) == 8 and copernicus.sulking() == ""
        # A map tile that hangs is still the outage it always was.
        for n in range(copernicus.TILE_TRIP_AFTER):
            with pytest.raises(copernicus.CopernicusError):
                copernicus.tile({"layers": "x", "bbox": f"t{n}"})
        assert copernicus.sulking()

    def test_a_frame_it_has_no_picture_for_says_what_eumetsat_said(self, monkeypatch):
        answer = self.Answer(kind="application/vnd.ogc.se_xml")
        answer.text = ('<ServiceExceptionReport><ServiceException code="InvalidDimensionValue">'
                       "\n  Time value out of range\n</ServiceException></ServiceExceptionReport>")
        monkeypatch.setattr(copernicus._session, "get", lambda *a, **kw: answer)
        with pytest.raises(copernicus.CopernicusError,
                           match="rather than an image: Time value out of range"):
            copernicus.tile({"layers": "x"})

    def test_the_sulk_is_short_enough_to_notice_a_recovery(self):
        """A satellite that publishes every ten minutes is unusable if a
        thirty-second outage costs a minute of refusals."""
        assert copernicus.TILE_SULK_SECONDS <= 30

    def test_a_host_that_answers_clears_the_memory_of_one_that_did_not(
            self, monkeypatch):
        monkeypatch.setattr(copernicus._session, "get", self._unreachable([]))
        self.trip(copernicus._session.get)
        assert copernicus.sulking(), "the failure was not remembered at all"
        # The sulk expired, so this one goes out and succeeds. The memory of
        # the outage has to go with it, or the next failure's twenty seconds
        # would start from an outage that is over.
        monkeypatch.setattr(copernicus, "TILE_SULK_SECONDS", 0)
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: self.Answer())
        assert copernicus.tile({"layers": "x"})[0] == b"PNGDATA"
        monkeypatch.setattr(copernicus, "TILE_SULK_SECONDS", 20)
        assert copernicus.sulking() == ""

    def test_a_refusal_with_a_status_is_not_a_reason_to_stop_asking(
            self, monkeypatch):
        """503 for one layer says nothing about the next: the host is there."""
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: self.Answer(code=503))
        for n in range(3):
            with pytest.raises(copernicus.CopernicusError, match="503"):
                copernicus.tile({"layers": f"x{n}"})
        assert copernicus.sulking() == ""

    def test_one_tile_does_not_wait_the_best_part_of_a_minute(self):
        """It is a few tens of kilobytes of a picture that already exists."""
        assert copernicus.TILE_TIMEOUT <= 15

    def test_the_timeout_asked_for_is_the_one_declared(self, monkeypatch):
        seen = {}
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: (seen.update(kw), self.Answer())[1])
        copernicus.tile({"layers": "x"})
        assert seen["timeout"] == copernicus.TILE_TIMEOUT

    def test_a_whole_area_picture_gets_longer(self, monkeypatch):
        seen = {}
        monkeypatch.setattr(copernicus._session, "get",
                            lambda *a, **kw: (seen.update(kw), self.Answer())[1])
        copernicus.tile({"layers": "x", "width": "768", "height": "500"})
        assert seen["timeout"] == copernicus.AREA_TIMEOUT
        assert copernicus.timeout_for({"width": "256", "height": "256"}) == copernicus.TILE_TIMEOUT
        assert copernicus.timeout_for({"width": "junk"}) == copernicus.TILE_TIMEOUT

    def test_a_closed_connection_is_retried_before_it_counts(self):
        """EUMETSAT closes idle connections; the pool can hand one out. The
        adapter retries that, a 502 and a 503, before anything here sees it."""
        adapter = copernicus._session.get_adapter("https://view.eumetsat.int/")
        retry = adapter.max_retries
        assert retry.total >= 2 and retry.read >= 1 and retry.connect >= 1
        assert {502, 503, 504, 429} <= set(retry.status_forcelist)
        assert retry.allowed_methods == frozenset({"GET"})

    def test_no_more_than_a_handful_go_to_eumetsat_at_once(self, monkeypatch):
        import threading as th
        inside, most, lock = [0], [0], th.Lock()

        def slow(*a, **kw):
            with lock:
                inside[0] += 1
                most[0] = max(most[0], inside[0])
            time.sleep(0.05)
            with lock:
                inside[0] -= 1
            return self.Answer()

        monkeypatch.setattr(copernicus._session, "get", slow)
        threads = [th.Thread(target=copernicus.tile, args=({"layers": "x", "bbox": str(n)},))
                   for n in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert most[0] <= copernicus.UPSTREAM_AT_ONCE


class TestEightHoursInHand:
    """How much history a staring satellite offers, and why that number.

    Asked for: the last eight hours, downloaded ahead of time so the loop
    runs smooth. The number is the feature -- four hours is a different
    answer -- and it is the product of two constants, so it is pinned as the
    product rather than as either one.
    """

    def test_the_window_is_eight_hours(self):
        step = copernicus.ASSUMED_STEP_MINUTES["mtg"]
        assert copernicus.FRAMES_OFFERED * step / 60 == 8

    def test_and_that_is_what_a_layer_actually_carries(self):
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:rgb_truecolour", title="MTG FCI True Colour",
                  extent=iso(0.5))), now=NOW)
        frames = [f for f in got["families"]
                  if f["key"] == "mtg"][0]["layers"][0]["frames"]
        first = dt.datetime.fromisoformat(frames[0]["time"].replace("Z", "+00:00"))
        last = dt.datetime.fromisoformat(frames[-1]["time"].replace("Z", "+00:00"))
        # Forty-eight frames span forty-seven gaps, so the span is eight hours
        # less one step -- stated exactly rather than approximately.
        assert last - first == dt.timedelta(hours=8) - dt.timedelta(
            minutes=copernicus.ASSUMED_STEP_MINUTES["mtg"])

    def test_a_declared_cadence_still_wins_over_the_assumed_one(self):
        # The window is a count of frames, so a service publishing every
        # fifteen minutes offers twelve hours rather than eight. That is the
        # right trade: the frames are what the animation is made of.
        got = copernicus.sort_layers(capabilities(
            layer("mtg_fd:rgb_truecolour", title="MTG FCI True Colour",
                  extent=f"{iso(30)}/{iso(0.5)}/PT15M")), now=NOW)
        entry = [f for f in got["families"] if f["key"] == "mtg"][0]["layers"][0]
        assert entry["step_minutes"] == 15
        assert len(entry["frames"]) == copernicus.FRAMES_OFFERED


class TestTwoDaysOverAnArea:
    """"Highlight an area and download all Fire Temperature RGB from it over the
    last 48 hours, and make a video."

    The backend's part is the list of frames: every one of a staring layer's
    frames over the last two days, at its own cadence, stopping where the
    service says its holdings start.
    """

    def entry(self, **extra):
        return {"id": "mtg_fd:rgb_firetemperature", "newest": "2026-11-07T12:00:00Z",
                "step_minutes": 10, **extra}

    def test_two_days_at_ten_minutes_is_288_frames(self):
        got = copernicus.history_frames(self.entry(), 48)
        assert len(got) == 288
        assert got[-1]["time"] == "2026-11-07T12:00:00Z"
        assert got[0]["time"] == "2026-11-05T12:10:00Z"

    def test_oldest_first_and_evenly_spaced(self):
        got = copernicus.history_frames(self.entry(), 2)
        times = [dt.datetime.fromisoformat(f["time"].replace("Z", "+00:00")) for f in got]
        assert times == sorted(times)
        assert {b - a for a, b in zip(times, times[1:])} == {dt.timedelta(minutes=10)}

    def test_it_stops_where_the_service_stops_holding(self):
        got = copernicus.history_frames(self.entry(oldest="2026-11-07T00:00:00Z"), 48)
        assert got[0]["time"] == "2026-11-07T00:00:00Z"
        assert len(got) == 73

    def test_its_own_cadence(self):
        assert len(copernicus.history_frames(self.entry(step_minutes=15), 48)) == 192

    def test_never_more_than_the_frame_ceiling(self):
        # 500 hours is cut to a fortnight, thinned to fit the ceiling.
        long = copernicus.history_frames(self.entry(), 500)
        assert len(long) <= copernicus.MOST_HISTORY_FRAMES
        first = dt.datetime.fromisoformat(long[0]["time"].replace("Z", "+00:00"))
        assert dt.datetime(2026, 11, 7, 12, tzinfo=dt.timezone.utc) - first <= dt.timedelta(days=14)
        fast = copernicus.history_frames(self.entry(step_minutes=1), 48)
        assert len(fast) <= copernicus.MOST_HISTORY_FRAMES

    def test_nothing_without_a_newest_frame(self):
        assert copernicus.history_frames({"id": "x"}, 48) == []

    def test_a_satellite_that_flies_over_gets_days(self):
        # Every satellite now: a polar orbiter's loop is whole days, each the
        # range covering every pass that day, as a transparent PNG so the map
        # shows through the gaps between swaths.
        got = copernicus.history(copernicus.demo(), "copernicus:s3_olci_truecolour", 48)
        assert got["daily"] is True and got["format"] == "image/png"
        assert all(f["time"].endswith("T23:59:59Z") and "/" in f["time"] for f in got["frames"])
        assert got["span"] == f"last {len(got['frames'])} days"

    def test_meteosat_stays_a_jpeg_of_frames(self):
        got = copernicus.history(copernicus.demo(), "mtg_fd:rgb_firetemperature", 48)
        assert got["daily"] is False and got["format"] == "image/jpeg"
        assert got["span"] == "last 48 hours"

    def test_days_back_from_the_newest_and_no_further_than_held(self):
        entry = {"newest": "2026-11-07T10:00:00Z"}
        got = copernicus.history_days(entry, 14)
        assert len(got) == 14
        assert got[0]["at"] == "2026-10-25" and got[-1]["at"] == "2026-11-07"
        held = copernicus.history_days({**entry, "oldest": "2026-11-04T06:00:00Z"}, 14)
        assert [f["at"] for f in held] == ["2026-11-04", "2026-11-05", "2026-11-06",
                                           "2026-11-07"]
        assert len(copernicus.history_days(entry, 500)) == copernicus.MOST_AREA_DAYS
        assert copernicus.history_days({}, 14) == []

    def test_only_a_layer_that_is_being_served(self):
        with pytest.raises(copernicus.CopernicusError, match="not a layer"):
            copernicus.history(copernicus.demo(), "mtg_fd:nothing", 48)

    def test_the_demo_answers_in_full(self):
        got = copernicus.history(copernicus.demo(), "mtg_fd:rgb_firetemperature", 48)
        assert len(got["frames"]) == 288 and got["hours"] == 48.0
        assert got["wms"] == copernicus.TILES

    def test_how_far_back_is_read_from_the_catalogue(self):
        assert mtg.oldest_time(
            "2026-11-05T00:00:00Z/2026-11-07T12:00:00Z/PT10M") == dt.datetime(
            2026, 11, 5, tzinfo=dt.timezone.utc)
        assert mtg.oldest_time(
            "2026-11-07T12:00:00Z,2026-11-06T12:00:00Z") == dt.datetime(
            2026, 11, 6, 12, tzinfo=dt.timezone.utc)
        assert mtg.oldest_time("") is None

    def test_the_route(self, monkeypatch):
        from fastapi.testclient import TestClient
        from backend import app as app_module, config
        monkeypatch.setattr(config, "DEMO_MODE", True)
        client = TestClient(app_module.app)
        ok = client.get("/api/copernicus/history",
                        params={"layer": "mtg_fd:rgb_firetemperature"})
        assert ok.status_code == 200 and len(ok.json()["frames"]) == 288
        assert client.get("/api/copernicus/history",
                          params={"layer": "mtg_fd:nothing"}).status_code == 400
        assert client.get("/api/copernicus/history",
                          params={"layer": "x", "hours": 24 * 14 + 1}).status_code == 422
        daily = client.get("/api/copernicus/history",
                           params={"layer": "copernicus:s3_olci_truecolour", "days": 2})
        assert daily.status_code == 200 and len(daily.json()["frames"]) == 2
        assert client.get("/api/copernicus/history",
                          params={"layer": "x", "days": 99}).status_code == 422

    def test_the_demo_draws_a_whole_area_picture_that_moves(self, monkeypatch):
        params = {"layers": "x", "width": "300", "height": "200",
                  "bbox": "3.7e6,3.4e6,4.1e6,3.8e6"}
        one = copernicus.demo_tile({**params, "time": "2026-11-07T12:00:00Z"})
        two = copernicus.demo_tile({**params, "time": "2026-11-07T18:00:00Z"})
        assert one[:8] == b"\x89PNG\r\n\x1a\n" and one != two


class TestLookingFurtherBack:
    """"Look back at Meteosat by more than 48 hours": up to a fortnight,
    thinned to fit, ending at any moment the service still holds."""

    def entry(self, **extra):
        return {"id": "mtg_fd:rgb_firetemperature", "newest": "2026-11-07T12:00:00Z",
                "oldest": "2026-10-10T00:00:00Z", "step_minutes": 10, **extra}

    @staticmethod
    def gaps(frames):
        times = [dt.datetime.fromisoformat(f["time"].replace("Z", "+00:00")) for f in frames]
        return {b - a for a, b in zip(times, times[1:])}

    def test_a_week_is_thinned_to_an_hour_and_still_ends_at_the_newest(self):
        got = copernicus.history_frames(self.entry(), 168)
        assert len(got) == 168 and self.gaps(got) == {dt.timedelta(hours=1)}
        assert got[-1]["time"] == "2026-11-07T12:00:00Z"

    def test_a_fortnight_fits_under_the_ceiling(self):
        got = copernicus.history_frames(self.entry(), 336)
        assert 150 < len(got) <= copernicus.MOST_HISTORY_FRAMES
        assert len(self.gaps(got)) == 1

    def test_two_days_is_still_every_frame(self):
        assert self.gaps(copernicus.history_frames(self.entry(), 48)) == {dt.timedelta(minutes=10)}

    def test_a_spacing_asked_for_is_kept_on_the_layers_grid(self):
        got = copernicus.history_frames(self.entry(), 24, every=25)
        assert self.gaps(got) == {dt.timedelta(minutes=30)}
        assert copernicus.every_for(24, 10, 60) == 60
        # A spacing that would come to too many frames is widened.
        assert copernicus.every_for(336, 10, 10) * 300 >= 336 * 60

    def test_it_can_end_at_an_earlier_moment(self):
        got = copernicus.history_frames(self.entry(), 6, end="2026-11-01T09:07:00Z")
        assert got[-1]["time"] == "2026-11-01T09:00:00Z"
        assert len(got) == 36

    def test_not_before_the_archive(self):
        with pytest.raises(copernicus.CopernicusError, match="holds this product back"):
            copernicus.history_frames(self.entry(), 6, end="2026-09-01T00:00:00Z")
        # Ending just after it starts: cut to what is held.
        got = copernicus.history_frames(self.entry(), 48, end="2026-10-10T06:00:00Z")
        assert got[0]["time"] == "2026-10-10T00:00:00Z" and len(got) == 37

    def test_days_can_end_earlier_too(self):
        got = copernicus.history_days({"newest": "2026-11-07T10:00:00Z"}, 3, end="2026-11-02")
        assert [f["at"] for f in got] == ["2026-10-31", "2026-11-01", "2026-11-02"]

    def test_the_plan_says_what_it_covers(self):
        demo = copernicus.demo()
        week = copernicus.history(demo, "mtg_fd:rgb_firetemperature", 168)
        assert week["span"] == "last 7 days" and week["every_minutes"] == 60
        assert week["oldest"] and week["newest"]
        newest = copernicus._when(week["newest"])
        end = (newest - dt.timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        earlier = copernicus.history(demo, "mtg_fd:rgb_firetemperature", 24, end=end)
        assert earlier["span"].startswith("24 hours to ") and earlier["span"].endswith("UTC")

    def test_the_route_takes_an_end_and_a_spacing(self, monkeypatch):
        from fastapi.testclient import TestClient
        from backend import app as app_module, config
        monkeypatch.setattr(config, "DEMO_MODE", True)
        client = TestClient(app_module.app)
        week = client.get("/api/copernicus/history",
                          params={"layer": "mtg_fd:rgb_firetemperature", "hours": 168})
        assert week.status_code == 200 and len(week.json()["frames"]) == 168
        newest = copernicus._when(week.json()["newest"])
        local = (newest - dt.timedelta(days=3)).strftime("%Y-%m-%dT%H:%M")
        got = client.get("/api/copernicus/history",
                         params={"layer": "mtg_fd:rgb_firetemperature", "hours": 12,
                                 "end": local, "every": 30})
        assert got.status_code == 200
        assert got.json()["every_minutes"] == 30 and len(got.json()["frames"]) == 24
        assert client.get("/api/copernicus/history",
                          params={"layer": "mtg_fd:rgb_firetemperature",
                                  "end": "not a time"}).status_code == 422
        assert client.get("/api/copernicus/history",
                          params={"layer": "mtg_fd:rgb_firetemperature",
                                  "end": "2000-01-01T00:00"}).status_code == 400


class TestMinimapTiles:
    """The video minimap's basemap, fetched through this app so the canvas a
    video is drawn on stays readable."""

    class Answer:
        def __init__(self, code=200, kind="image/png", body=b"\x89PNG tile"):
            self.status_code, self.content = code, body
            self.ok = code < 400
            self.headers = {"Content-Type": kind}

    def client(self):
        from fastapi.testclient import TestClient
        from backend import app as app_module
        return TestClient(app_module.app), app_module

    def test_one_fixed_service_and_whole_numbers_only(self, monkeypatch):
        client, app_module = self.client()
        asked = []
        monkeypatch.setattr(app_module.requests, "get",
                            lambda url, **kw: asked.append(url) or self.Answer())
        app_module._minimap_tiles.clear()
        got = client.get("/api/minimap/tile/7/46/71")
        assert got.status_code == 200 and got.content == b"\x89PNG tile"
        assert asked == [app_module.MINIMAP_TILES.format(z=7, y=46, x=71)]
        assert asked[0].startswith("https://server.arcgisonline.com/")
        client.get("/api/minimap/tile/7/46/71")
        assert len(asked) == 1, "held once fetched"
        assert client.get("/api/minimap/tile/3/9/2").status_code == 404
        assert client.get("/api/minimap/tile/x/1/1").status_code == 422

    def test_a_refusal_is_an_error_not_a_tile(self, monkeypatch):
        client, app_module = self.client()
        app_module._minimap_tiles.clear()
        monkeypatch.setattr(app_module.requests, "get",
                            lambda url, **kw: self.Answer(403, "text/html"))
        assert client.get("/api/minimap/tile/5/10/12").status_code == 502


class TestOnlyFramesThatExist:
    """The area loop asks for the instants EUMETSAT lists, not a regular grid
    that runs straight through every gap in its archive."""

    NEWEST = dt.datetime(2026, 12, 19, 12, 0, tzinfo=dt.timezone.utc)

    def listed(self, gaps=(), late=()):
        """Two days of ten-minute frames, less some, some stamped late."""
        out = []
        for n in range(2 * 144):
            when = self.NEWEST - dt.timedelta(minutes=10 * n)
            if any(a <= when < b for a, b in gaps):
                continue
            if when in late:
                when += dt.timedelta(minutes=2)
            out.append(when)
        return tuple(sorted(out))

    def entry(self, monkeypatch, listed):
        monkeypatch.setitem(copernicus.mtg.HELD, "mtg_fd:test", listed)
        return {"id": "mtg_fd:test", "newest": copernicus.mtg._stamp(listed[-1]),
                "step_minutes": 10}

    def test_a_gap_in_the_archive_is_left_out_not_asked_for(self, monkeypatch):
        hole = (self.NEWEST - dt.timedelta(hours=10), self.NEWEST - dt.timedelta(hours=6))
        entry = self.entry(monkeypatch, self.listed(gaps=[hole]))
        got = copernicus.history_frames(entry, 48)
        times = {f["time"] for f in got}
        assert len(got) == 288 - 24
        assert not any(hole[0] <= copernicus._when(t) < hole[1] for t in times)
        assert got[-1]["time"] == "2026-12-19T12:00:00Z"

    def test_a_frame_stamped_late_is_the_one_asked_for(self, monkeypatch):
        late = self.NEWEST - dt.timedelta(hours=3)
        entry = self.entry(monkeypatch, self.listed(late=[late]))
        times = {f["time"] for f in copernicus.history_frames(entry, 24)}
        assert "2026-12-19T09:02:00Z" in times and "2026-12-19T09:00:00Z" not in times

    def test_a_thinned_loop_takes_one_held_frame_per_slot(self, monkeypatch):
        entry = self.entry(monkeypatch, self.listed())
        got = copernicus.history_frames(entry, 48, every=60)
        assert len(got) == 48
        gaps = {copernicus._when(b["time"]) - copernicus._when(a["time"])
                for a, b in zip(got, got[1:])}
        assert gaps == {dt.timedelta(hours=1)}

    def test_it_can_still_end_earlier(self, monkeypatch):
        entry = self.entry(monkeypatch, self.listed())
        got = copernicus.history_frames(entry, 6, end="2026-12-18T20:05:00Z")
        assert got[-1]["time"] == "2026-12-18T20:00:00Z" and len(got) == 36

    def test_a_list_from_an_older_catalogue_is_not_used(self, monkeypatch):
        listed = self.listed()
        monkeypatch.setitem(copernicus.mtg.HELD, "mtg_fd:test", listed[:-6])
        entry = {"id": "mtg_fd:test", "newest": "2026-12-19T12:00:00Z", "step_minutes": 10}
        got = copernicus.history_frames(entry, 2)
        assert got[-1]["time"] == "2026-12-19T12:00:00Z" and len(got) == 12

    def test_the_catalogue_lists_its_instants(self):
        since = dt.datetime(2026, 12, 19, 0, 0, tzinfo=dt.timezone.utc)
        listed = copernicus.mtg.instants(
            "2026-12-18T23:50:00Z,2026-12-19T00:00:00Z,2026-12-19T00:12:00Z", since)
        assert [w.strftime("%H:%M") for w in listed] == ["00:00", "00:12"]
        expanded = copernicus.mtg.instants(
            "2026-12-18T00:00:00Z/2026-12-19T01:00:00Z/PT10M", since)
        assert len(expanded) == 7 and expanded[0] == since
        assert copernicus.mtg.instants("2026-12-18T00:00:00Z/2026-12-19T01:00:00Z", since) == ()
