"""Fixtures for testing."""

import asyncio
from collections.abc import Callable
from typing import Any
from uuid import uuid4

import pytest
from homeassistant.components.light import ColorMode, LightEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import async_get_platforms
from homeassistant.setup import async_setup_component
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    MockEntityPlatform,
)

from custom_components.lightener.light import LightenerLight


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(
    enable_custom_integrations,
):  # pylint: disable=unused-argument
    """Enable custom integrations for all tests."""
    yield


@pytest.fixture(autouse=True)
async def setup_test_lights(hass: HomeAssistant):
    """Register test lights used in tests."""

    lights = [
        {
            "unique_id": test,
            "name": test,
            "default_entity_id": f"light.{test}",
            "turn_on": [],
            "turn_off": [],
            "set_level": [],
        }
        for test in ["test1", "test2", "test_onoff", "test_temp"]
    ]

    # Make test_onoff support on/off only
    del lights[2]["set_level"]

    # Make test_temp support rgb and temperature
    lights[3]["set_rgb"] = []
    lights[3]["set_temperature"] = []

    await async_setup_component(hass, "template", {"template": [{"light": lights}]})
    await hass.async_block_till_done()


@pytest.fixture
async def create_lightener(
    hass: HomeAssistant,
) -> Callable[[str, dict], LightenerLight]:
    """Create a function used to create Lightners."""

    async def creator(
        name: str | None = None,
        config: dict | None = None,
        version: int | None = None,
    ) -> str:
        kwargs = {
            "domain": "lightener",
            "unique_id": str(uuid4()),
            "data": (
                {
                    "friendly_name": name or "Test",
                    "entities": {"light.test1": {}},
                }
                if config is None
                else config
            ),
        }
        if version is not None:
            kwargs["version"] = version
        entry = MockConfigEntry(**kwargs)
        entry.add_to_hass(hass)

        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.async_block_till_done()

        platform = async_get_platforms(hass, "lightener")
        return platform[0].entities["light.test"]

    return creator


class FakeLight(LightEntity):
    """A light which reports back what it is sent, as a real one does."""

    _attr_should_poll = False
    _attr_is_on = False
    _attr_brightness = 255
    _attr_min_color_temp_kelvin = 2000
    _attr_max_color_temp_kelvin = 9000

    def __init__(self, name: str, *color_modes: ColorMode) -> None:
        """Initialize the light."""
        self.entity_id = f"light.{name}"
        self._attr_name = name
        self._attr_supported_color_modes = set(color_modes)
        self._attr_color_mode = color_modes[0]
        self.calls: list[dict] = []
        self.turn_on_error: Exception | None = None
        self.fail_turn_off = False
        self.blocker: asyncio.Event | None = None

    async def async_turn_on(self, **kwargs: Any) -> None:
        """Turn on and store the received attributes."""
        if self.blocker:
            await self.blocker.wait()
        if self.turn_on_error:
            raise self.turn_on_error
        self.calls.append(kwargs)
        self._attr_is_on = True
        for attribute, value in kwargs.items():
            mode = attribute.removesuffix("_kelvin").removesuffix("_color")
            if mode in self._attr_supported_color_modes:
                self._attr_color_mode = ColorMode(mode)
            setattr(self, f"_attr_{attribute}", value)
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs: Any) -> None:
        """Turn off or fail."""
        if self.fail_turn_off:
            raise HomeAssistantError("Failed to turn off")
        self._attr_is_on = False
        self.async_write_ha_state()


@pytest.fixture
async def add_lights(hass: HomeAssistant) -> Callable:
    """Create a function used to register fake lights."""

    async def add(*lights: FakeLight) -> None:
        platform = MockEntityPlatform(hass, domain="light", platform_name="fake")
        await platform.async_add_entities(lights)
        await hass.async_block_till_done()

    return add
