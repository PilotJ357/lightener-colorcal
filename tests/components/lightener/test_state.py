"""Tests for the state of the Lightener, with lights which behave as real ones."""

import asyncio

import pytest
from homeassistant.components.light import ColorMode
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError

from .conftest import FakeLight


async def call(hass: HomeAssistant, service: str, entity_id: str, **data) -> None:
    """Call a light service."""
    await hass.services.async_call(
        "light", service, {"entity_id": entity_id, **data}, blocking=True
    )
    await hass.async_block_till_done()


async def create(create_lightener, add_lights, *lights: FakeLight) -> None:
    """Create light.test, controlling the given lights."""
    await add_lights(*lights)
    await create_lightener(
        config={
            "friendly_name": "Test",
            "entities": {light.entity_id: {} for light in lights},
        }
    )


@pytest.mark.parametrize(
    "modes",
    [(ColorMode.RGB, ColorMode.COLOR_TEMP), (ColorMode.HS,), (ColorMode.RGBW,)],
)
async def test_unknown_color_mode(
    hass: HomeAssistant, create_lightener, add_lights, caplog, modes
):
    """Test that the state is written when a light doesn't know its color mode."""
    light = FakeLight("a", *modes)
    light._attr_color_mode = ColorMode.UNKNOWN
    await create(create_lightener, add_lights, light)

    await call(hass, "turn_on", "light.test", brightness=100)

    state = hass.states.get("light.test")
    assert state.state == "on"
    assert state.attributes["brightness"] == 100
    assert state.attributes["color_mode"] in modes
    assert "unsupported color mode" not in caplog.text


async def test_failed_turn_off(hass: HomeAssistant, create_lightener, add_lights):
    """Test that the state is still updated after failing to turn off."""
    light = FakeLight("a", ColorMode.BRIGHTNESS)
    await create(create_lightener, add_lights, light)
    await call(hass, "turn_on", "light.test")

    light.fail_turn_off = True
    with pytest.raises(HomeAssistantError):
        await call(hass, "turn_off", "light.test")
    light.fail_turn_off = False

    assert hass.states.get("light.test").state == "on"
    await call(hass, "turn_off", "light.a")
    assert hass.states.get("light.test").state == "off"


async def test_cancelled_turn_on(hass: HomeAssistant, create_lightener, add_lights):
    """Test that the state is still updated after turn_on gets cancelled."""
    light = FakeLight("a", ColorMode.BRIGHTNESS)
    await create(create_lightener, add_lights, light)

    light.blocker = asyncio.Event()
    task = hass.async_create_task(call(hass, "turn_on", "light.test"))
    await asyncio.sleep(0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    light.blocker = None

    await call(hass, "turn_on", "light.a")
    assert hass.states.get("light.test").state == "on"


async def test_brightness_changed_by_others(
    hass: HomeAssistant, create_lightener, add_lights
):
    """Test that an old brightness doesn't come back when a light is changed directly."""
    await create(
        create_lightener,
        add_lights,
        FakeLight("a", ColorMode.BRIGHTNESS),
        FakeLight("b", ColorMode.BRIGHTNESS),
    )

    def brightness() -> int:
        return hass.states.get("light.test").attributes["brightness"]

    await call(hass, "turn_on", "light.test", brightness=200)
    assert brightness() == 200

    # Both lights match 100.
    await call(hass, "turn_on", "light.a", brightness=100)
    await call(hass, "turn_on", "light.b", brightness=100)
    assert brightness() == 100

    # There is no match, so it stays.
    await call(hass, "turn_on", "light.a", brightness=50)
    assert brightness() == 100


async def test_turn_off_twice(hass: HomeAssistant, create_lightener, add_lights):
    """Test that the brightness is restored after turning off more than once."""
    light = FakeLight("a", ColorMode.BRIGHTNESS)
    await create(create_lightener, add_lights, light)

    await call(hass, "turn_on", "light.test", brightness=100)
    await call(hass, "turn_off", "light.test")
    await call(hass, "turn_off", "light.test")
    light._attr_brightness = 255
    await call(hass, "turn_on", "light.test")

    assert light.calls[-1]["brightness"] == 100
