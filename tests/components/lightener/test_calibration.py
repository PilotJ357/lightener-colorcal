"""Tests for the color calibration, going through the Home Assistant services."""

import pytest
from homeassistant.components.light import ColorMode
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
from homeassistant.util import color as color_util

from custom_components.lightener.calibration import (
    ColorCalibration,
    Curve,
    create_value_map,
)
from custom_components.lightener.light import PLATFORM_SCHEMA, async_setup_platform

from .conftest import FakeLight

COLOR_TEMP = {"color_temp": {"2700": "2550", "6500": "6350"}}
RGB = {"rgb": {"r": {"255": "240"}, "b": {"0": "0", "128": "90", "255": "200"}}}

COLORS = [(255, 200, 255), (255, 0, 0), (0, 0, 255), (30, 255, 120), (255, 255, 255)]


@pytest.fixture
def setup_calibrated(create_lightener, add_lights):
    """Create a function which creates light.test, controlling the given lights."""

    async def setup(calibration: dict, *lights: FakeLight, others: tuple = ()) -> None:
        await add_lights(*lights, *others)
        await create_lightener(
            config={
                "friendly_name": "Test",
                "entities": {
                    **{
                        li.entity_id: {"color_calibration": calibration}
                        for li in lights
                    },
                    **{li.entity_id: {} for li in others},
                },
            },
            version=3,
        )

    return setup


async def turn_on(hass: HomeAssistant, entity_id: str = "light.test", **data) -> None:
    """Call the turn_on service."""
    await hass.services.async_call(
        "light", "turn_on", {"entity_id": entity_id, **data}, blocking=True
    )
    await hass.async_block_till_done()


def reported(hass: HomeAssistant, attribute: str):
    """Return an attribute of the Lightener."""
    return hass.states.get("light.test").attributes[attribute]


###########################################################
### Curves


def test_create_value_map():
    """Test the interpolation between points."""
    assert create_value_map({}) is None

    value_map = create_value_map({"128": "200"})
    assert list(value_map) == list(range(256))
    assert [value_map[i] for i in (0, 64, 128, 255)] == [0, 100, 200, 255]

    assert create_value_map({"0": "10", "255": "245"})[0] == 10


def test_create_value_map_points_beyond_defaults():
    """Test that defaults are not added in the middle of the configured points."""
    value_map = create_value_map({"1500": "1400", "8000": "7900"}, 1800, 6500)
    assert value_map[1800] == 1700
    assert value_map[6500] == 6400


def test_curve_beyond_its_range():
    """Test that the offset of the last point is kept beyond it."""
    curve = Curve(create_value_map({"2700": "2550", "6500": "6350"}, 1800, 6500))
    assert curve.apply(9000) == 8850
    assert curve.revert(8850) == 9000
    assert curve.apply(1500) == 1500
    assert curve.revert(1500) == 1500


@pytest.mark.parametrize(
    "config", [{"2700": "2550"}, {"4000": "3000"}, {"2000": "3000", "5000": "3500"}]
)
def test_curve_revert_is_stable(config):
    """Test that applying a reverted value gives the same value."""
    curve = Curve(create_value_map(config, 1800, 6500))
    for kelvin in range(1500, 9000, 7):
        sent = curve.apply(kelvin)
        assert curve.apply(curve.revert(sent)) == sent


def test_curve_flat():
    """Test reverting when all values have the same output."""
    curve = Curve(create_value_map({"0": "0", "255": "0"}))
    assert 0 <= curve.revert(0) <= 255


def test_invalid_configuration_is_ignored(caplog):
    """Test that a bad configuration, saved by older versions, is ignored."""
    for config in ({"color_temp": {"2700": "warm"}}, {"rgb": 1}, {"x": {}}, [1], "x"):
        caplog.clear()
        assert ColorCalibration("light.test1", config).is_active is False
        assert "invalid color calibration of `light.test1`" in caplog.text

    assert ColorCalibration("light.test1", None).is_active is False


###########################################################
### Sent colors


async def test_color_temp(hass: HomeAssistant, setup_calibrated):
    """Test that only calibrated lights get a calibrated color temperature."""
    light = FakeLight("a", ColorMode.COLOR_TEMP)
    other = FakeLight("b", ColorMode.COLOR_TEMP)
    await setup_calibrated(COLOR_TEMP, light, others=(other,))

    await turn_on(hass, color_temp_kelvin=4000)

    assert light.calls[-1]["color_temp_kelvin"] == 3850
    assert other.calls[-1]["color_temp_kelvin"] == 4000

    await turn_on(hass, color_temp_kelvin=9000)
    assert light.calls[-1]["color_temp_kelvin"] == 8850


@pytest.mark.parametrize("mode", [ColorMode.RGB, ColorMode.HS, ColorMode.XY])
@pytest.mark.parametrize("color", COLORS)
async def test_rgb_in_every_color_mode(
    hass: HomeAssistant, setup_calibrated, mode, color
):
    """Test that the same color results in the same correction in all color modes."""
    light = FakeLight("a", mode)
    await setup_calibrated(RGB, light)

    await turn_on(hass, rgb_color=color)

    expected = ColorCalibration("light.a", RGB).rgb(*color)
    if mode == ColorMode.RGB:
        assert light.calls[-1]["rgb_color"] == expected
    elif mode == ColorMode.HS:
        assert light.calls[-1]["hs_color"] == pytest.approx(
            color_util.color_RGB_to_hs(*expected), abs=1.5
        )
    else:
        assert light.calls[-1]["xy_color"] == pytest.approx(
            color_util.color_RGB_to_xy(*expected), abs=0.01
        )


async def test_rgbw_and_rgbww(hass: HomeAssistant, setup_calibrated):
    """Test that the white channels are kept as is."""
    rgbw = FakeLight("a", ColorMode.RGBW)
    rgbww = FakeLight("b", ColorMode.RGBWW)
    await setup_calibrated(RGB, rgbw, rgbww)

    await turn_on(hass, rgbw_color=(255, 100, 128, 70))
    assert rgbw.calls[-1]["rgbw_color"] == (240, 100, 90, 70)

    await turn_on(hass, rgbww_color=(255, 100, 128, 70, 80))
    assert rgbww.calls[-1]["rgbww_color"] == (240, 100, 90, 70, 80)


async def test_color_calibrated_to_black(hass: HomeAssistant, setup_calibrated):
    """Test that a channel which is calibrated away doesn't turn the light white."""
    light = FakeLight("a", ColorMode.HS)
    await setup_calibrated({"rgb": {"b": {"255": "0"}}}, light)

    await turn_on(hass, hs_color=(240, 100))
    assert light.calls[-1]["hs_color"] == (240, 100)


###########################################################
### Reported colors


async def test_color_temp_reported_is_requested(hass: HomeAssistant, setup_calibrated):
    """Test that setting the reported color temperature again has no effect."""
    light = FakeLight("a", ColorMode.COLOR_TEMP)
    await setup_calibrated(COLOR_TEMP, light)

    await turn_on(hass, color_temp_kelvin=4000)

    for _i in range(5):
        assert reported(hass, "color_temp_kelvin") == 4000
        await turn_on(hass, color_temp_kelvin=reported(hass, "color_temp_kelvin"))

    assert light.calls[-1]["color_temp_kelvin"] == 3850

    # Set directly on the light, as if the Lightener knew nothing about it.
    await turn_on(hass, "light.a", color_temp_kelvin=5000)
    assert reported(hass, "color_temp_kelvin") == 5150


async def test_color_temp_scene(hass: HomeAssistant, setup_calibrated):
    """Test that saving and restoring scenes doesn't change the light."""
    light = FakeLight("a", ColorMode.COLOR_TEMP)
    await setup_calibrated(COLOR_TEMP, light)
    await async_setup_component(hass, "scene", {})

    await turn_on(hass, color_temp_kelvin=4000)

    for _i in range(3):
        await hass.services.async_call(
            "scene",
            "create",
            {"scene_id": "test", "snapshot_entities": ["light.test"]},
            blocking=True,
        )
        await hass.services.async_call(
            "light", "turn_off", {"entity_id": "light.test"}, blocking=True
        )
        await hass.services.async_call(
            "scene", "turn_on", {"entity_id": "scene.test"}, blocking=True
        )
        await hass.async_block_till_done()
        assert light.calls[-1]["color_temp_kelvin"] == 3850


@pytest.mark.parametrize(
    ("mode", "attribute"),
    [
        (ColorMode.RGB, "rgb_color"),
        (ColorMode.HS, "hs_color"),
        (ColorMode.XY, "xy_color"),
        (ColorMode.RGBW, "rgbw_color"),
        (ColorMode.RGBWW, "rgbww_color"),
    ],
)
@pytest.mark.parametrize("color", COLORS)
async def test_color_reported_is_requested(
    hass: HomeAssistant, setup_calibrated, mode, attribute, color
):
    """Test that setting the reported color again has no effect."""
    light = FakeLight("a", mode)
    await setup_calibrated(RGB, light)

    await turn_on(hass, rgb_color=color)
    first_sent, first_reported = light.calls[-1], reported(hass, attribute)

    for _i in range(5):
        await turn_on(hass, **{attribute: reported(hass, attribute)})
        assert reported(hass, attribute) == pytest.approx(first_reported)
        assert light.calls[-1][attribute] == pytest.approx(first_sent[attribute])


@pytest.mark.parametrize("mode", [ColorMode.RGB, ColorMode.HS, ColorMode.XY])
@pytest.mark.parametrize("color", COLORS)
async def test_color_set_on_the_light(
    hass: HomeAssistant, setup_calibrated, mode, color
):
    """Test that colors not sent by the Lightener are reported without calibration."""
    light = FakeLight("a", mode)
    await setup_calibrated(RGB, light)

    # What the Lightener would send for the color, but sent by someone else.
    sent = ColorCalibration("light.a", RGB).rgb(*color)
    await turn_on(hass, "light.a", rgb_color=sent)

    if mode == ColorMode.XY:
        # Converting xy to RGB is too imprecise to compare the latter.
        expected = color_util.color_RGB_to_xy(*color)
        assert reported(hass, "xy_color") == pytest.approx(expected, abs=0.02)
    else:
        assert reported(hass, "rgb_color") == pytest.approx(color, abs=6)


async def test_mixed_color_modes(hass: HomeAssistant, setup_calibrated):
    """Test that lights in a mixed group are all calibrated, whatever the attribute."""
    rgb, hs = FakeLight("a", ColorMode.RGB), FakeLight("b", ColorMode.HS)
    await setup_calibrated(RGB, rgb, hs)

    await turn_on(hass, hs_color=(300, 50))

    assert rgb.calls[-1]["rgb_color"] != (255, 128, 255)
    assert hs.calls[-1]["hs_color"] != (300, 50)
    assert reported(hass, "hs_color") == pytest.approx((300, 50), abs=0.5)


async def test_uncalibrated_lights_pass_through(hass: HomeAssistant, setup_calibrated):
    """Test that colors are not touched without calibration."""
    light = FakeLight("a", ColorMode.RGB, ColorMode.COLOR_TEMP)
    await setup_calibrated({}, light)

    await turn_on(hass, rgb_color=(100, 200, 50))
    assert light.calls[-1]["rgb_color"] == (100, 200, 50)
    assert reported(hass, "rgb_color") == (100, 200, 50)

    await turn_on(hass, color_temp_kelvin=9000)
    assert light.calls[-1]["color_temp_kelvin"] == 9000


async def test_configuration_yaml(hass: HomeAssistant, add_lights):
    """Test both formats supported in configuration.yaml."""
    plain, full = FakeLight("a", ColorMode.HS), FakeLight("b", ColorMode.COLOR_TEMP)
    await add_lights(plain, full)

    config = PLATFORM_SCHEMA(
        {
            "platform": "lightener",
            "lights": {
                "test": {
                    "friendly_name": "Test",
                    "entities": {
                        "light.a": {50: 100},
                        "light.b": {
                            "brightness": {50: 0},
                            "color_calibration": {"color_temp": {2700: 2550}},
                        },
                    },
                }
            },
        }
    )
    lights = []
    await async_setup_platform(hass, config, lights.extend)
    await add_lights(*lights)

    await turn_on(hass, brightness=255, color_temp_kelvin=2700)
    assert full.calls[-1]["color_temp_kelvin"] == 2550

    await turn_on(hass, brightness=128)
    assert hass.states.get("light.a").attributes["brightness"] == 255
    assert hass.states.get("light.b").state == "off"
