"""Tests for the calibration panel and its commands."""

import pytest
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.lightener.const import DOMAIN

CALIBRATION = {"color_temp": {"2700": "2550"}}


@pytest.fixture
async def entry(hass: HomeAssistant) -> MockConfigEntry:
    """Create a Lightener with two lights."""
    config_entry = MockConfigEntry(
        domain=DOMAIN,
        version=3,
        data={
            "friendly_name": "Test",
            "entities": {
                "light.test1": {"brightness": {"10": "20"}, "color_calibration": {}},
                "light.test_temp": {"color_calibration": CALIBRATION},
            },
        },
    )
    config_entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(config_entry.entry_id)
    await hass.async_block_till_done()
    return config_entry


async def send(client, command: str, **data) -> dict:
    """Send a command and return its response."""
    await client.send_json_auto_id({"type": f"lightener/calibration/{command}", **data})
    return await client.receive_json()


async def test_list(hass: HomeAssistant, hass_ws_client, entry) -> None:
    """Test listing the lights with their calibration."""
    response = await send(await hass_ws_client(hass), "list")

    assert response["result"] == [
        {
            "entry_id": entry.entry_id,
            "name": "Test",
            "entity_id": "light.test",
            "lights": [
                {"entity_id": "light.test1", "color_calibration": {}},
                {"entity_id": "light.test_temp", "color_calibration": CALIBRATION},
            ],
        }
    ]


async def test_save(hass: HomeAssistant, hass_ws_client, entry) -> None:
    """Test that saving replaces the calibration of a single light, and applies it."""
    response = await send(
        await hass_ws_client(hass),
        "save",
        entry_id=entry.entry_id,
        entity_id="light.test1",
        color_calibration={"color_temp": {"3000": 2900}},
    )

    assert response["success"] is True
    assert entry.data == {
        "friendly_name": "Test",
        "entities": {
            "light.test1": {
                "brightness": {"10": "20"},
                "color_calibration": {"color_temp": {"3000": "2900"}},
            },
            "light.test_temp": {"color_calibration": CALIBRATION},
        },
    }
    assert hass.states.get("light.test") is not None


async def test_save_errors(hass: HomeAssistant, hass_ws_client, entry) -> None:
    """Test that nothing is saved when the request is wrong."""
    client = await hass_ws_client(hass)
    before = entry.data
    good = {
        "entry_id": entry.entry_id,
        "entity_id": "light.test1",
        "color_calibration": CALIBRATION,
    }

    response = await send(
        client, "save", **{**good, "color_calibration": {"rgb": {"r": {"255": "300"}}}}
    )
    assert response["error"]["code"] == "invalid_format"

    for wrong in ({"entry_id": "x"}, {"entity_id": "light.other"}):
        response = await send(client, "save", **{**good, **wrong})
        assert response["error"]["code"] == "not_found"

    assert entry.data == before


async def test_admin_only(
    hass: HomeAssistant, hass_ws_client, hass_admin_user, entry
) -> None:
    """Test that only administrators can use the commands."""
    client = await hass_ws_client(hass)
    hass_admin_user.groups = []

    assert (await send(client, "list"))["error"]["code"] == "unauthorized"


async def test_panel(hass: HomeAssistant, hass_client) -> None:
    """Test that the panel is registered, and its files served, with the frontend."""
    assert await async_setup_component(hass, "http", {})
    hass.config.components.add("frontend")
    assert await async_setup_component(hass, DOMAIN, {})

    panel = hass.data["frontend_panels"]["lightener"].to_response()
    assert panel["require_admin"] is True

    client = await hass_client()
    url = panel["config"]["_panel_custom"]["module_url"]
    response = await client.get(url)
    assert response.status == 200
    assert "lightener-calibration-panel" in await response.text()


async def test_no_frontend(hass: HomeAssistant) -> None:
    """Test that the integration works without the frontend."""
    assert await async_setup_component(hass, DOMAIN, {})
    assert "lightener" not in hass.data.get("frontend_panels", {})
