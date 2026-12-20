"""Tests for the calibration panel and its commands."""

import asyncio
import json
from pathlib import Path

import pytest
from homeassistant.components.light import ColorMode
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.lightener.calibration import ColorCalibration
from custom_components.lightener.const import DOMAIN

from .conftest import FakeLight

DOMAIN_PATH = Path(__file__).parents[3] / "custom_components" / DOMAIN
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
    assert response["result"] == {"color_temp": {"3000": "2900"}}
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


async def test_save_keeps_the_other_part(
    hass: HomeAssistant, hass_ws_client, entry
) -> None:
    """Test that color_temp and rgb are saved, and cleared, independently."""
    client = await hass_ws_client(hass)
    target = {"entry_id": entry.entry_id, "entity_id": "light.test_temp"}
    rgb = {"r": {"255": "200"}}

    for sent, expected in (
        ({"rgb": rgb}, {**CALIBRATION, "rgb": rgb}),
        (
            {"color_temp": {"4000": "3900"}},
            {"color_temp": {"4000": "3900"}, "rgb": rgb},
        ),
        ({"color_temp": {}}, {"rgb": rgb}),
        ({"color_temp": {}, "rgb": {}}, {}),
    ):
        response = await send(client, "save", **target, color_calibration=sent)
        assert response["result"] == expected
        assert (
            entry.data["entities"]["light.test_temp"]["color_calibration"] == expected
        )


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

    for command, data in (
        ("list", {}),
        ("session", {"entity_ids": ["light.test1"]}),
        (
            "save",
            {"entry_id": "x", "entity_id": "light.test1", "color_calibration": {}},
        ),
    ):
        response = await send(client, command, **data)
        assert response["error"]["code"] == "unauthorized"


@pytest.fixture
async def lights(hass: HomeAssistant, add_lights) -> tuple[FakeLight, ...]:
    """Create a light which is on, two which are off and one without colors."""
    lights = (
        FakeLight("on", ColorMode.COLOR_TEMP, ColorMode.RGB),
        FakeLight("off", ColorMode.COLOR_TEMP, ColorMode.RGB),
        FakeLight("untouched", ColorMode.RGB),
        FakeLight("white", ColorMode.BRIGHTNESS),
    )
    await add_lights(*lights)
    await call(hass, "on", brightness=77, rgb_color=[1, 2, 3])
    return lights


async def call(hass: HomeAssistant, name: str, **data) -> None:
    """Turn on a light."""
    data["entity_id"] = f"light.{name}"
    await hass.services.async_call("light", "turn_on", data, blocking=True)


@pytest.mark.parametrize("is_disconnected", [False, True])
async def test_session(
    hass: HomeAssistant, hass_ws_client, entry, lights, is_disconnected
) -> None:
    """Test that the lights are restored, even if the browser just disappears."""
    client = await hass_ws_client(hass)
    names = ("on", "off", "untouched", "white")
    entity_ids = [f"light.{name}" for name in names]
    session = await send(client, "session", entity_ids=entity_ids)
    assert session["success"] is True

    # Nobody else can use them meanwhile.
    response = await send(client, "session", entity_ids=["light.on"])
    assert response["error"]["code"] == "in_use"

    for name in ("on", "off"):
        await call(hass, name, brightness=255, color_temp_kelvin=6500)
    await call(hass, "white", brightness=255)

    if is_disconnected:
        await client.close()
    else:
        await client.send_json_auto_id(
            {"type": "unsubscribe_events", "subscription": session["id"]}
        )
        assert (await client.receive_json())["success"] is True
    await hass.async_block_till_done()

    state = hass.states.get("light.on")
    assert state.state == "on"
    assert state.attributes["color_mode"] == "rgb"
    assert state.attributes["rgb_color"] == (1, 2, 3)
    assert state.attributes["brightness"] == 77

    for name in ("off", "untouched", "white"):
        assert hass.states.get(f"light.{name}").state == "off"

    # It would turn on with the last color otherwise.
    assert lights[1].calls[-1]["color_temp_kelvin"] == 3000
    assert lights[2].calls == []

    client = await hass_ws_client(hass)
    assert (await send(client, "session", entity_ids=entity_ids))["success"] is True


async def test_session_waits_for_the_previous_one(
    hass: HomeAssistant, hass_ws_client, entry, lights
) -> None:
    """Test that a session never remembers the colors of the previous one."""
    client = await hass_ws_client(hass)
    for is_last in (False, True):
        session = await send(client, "session", entity_ids=["light.on"])
        assert session["success"] is True
        await call(hass, "on", brightness=255, color_temp_kelvin=6500)

        lights[0].blocker = asyncio.Event()
        await client.send_json_auto_id(
            {"type": "unsubscribe_events", "subscription": session["id"]}
        )
        assert (await client.receive_json())["success"] is True
        if not is_last:
            hass.loop.call_later(0.05, lights[0].blocker.set)
            # This one is asked for while the light is still being restored.
            continue
        lights[0].blocker.set()
    await hass.async_block_till_done()

    assert hass.states.get("light.on").attributes["rgb_color"] == (1, 2, 3)


async def test_session_survives_broken_lights(
    hass: HomeAssistant, hass_ws_client, entry, lights, caplog
) -> None:
    """Test that a light which fails doesn't prevent restoring the others."""
    client = await hass_ws_client(hass)
    entity_ids = ["light.off", "light.on", "light.gone"]
    session = await send(client, "session", entity_ids=entity_ids)
    for name in ("on", "off"):
        await call(hass, name, color_temp_kelvin=6500)

    lights[1].fail_turn_off = True
    await client.send_json_auto_id(
        {"type": "unsubscribe_events", "subscription": session["id"]}
    )
    await client.receive_json()
    await hass.async_block_till_done()

    assert hass.states.get("light.on").attributes["rgb_color"] == (1, 2, 3)
    assert "Could not restore `light.off`" in caplog.text


def test_curves_match_the_frontend() -> None:
    """Test the cases that the JavaScript tests also use, as both must agree."""
    path = Path(__file__).parents[2] / "frontend" / "curves.json"
    for case in json.loads(path.read_text()):
        calibration = ColorCalibration("light.test", case["calibration"])
        if "kelvin" in case:
            assert calibration.color_temp(case["kelvin"]) == case["expected"]
        else:
            assert list(calibration.rgb(*case["rgb"])) == case["expected"]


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

    # All files are next to it, and none has tests or other leftovers.
    for path in Path(DOMAIN_PATH, "frontend").iterdir():
        assert path.suffix == ".js"
        response = await client.get(f"{url.rpartition('/')[0]}/{path.name}")
        assert response.status == 200
        assert "javascript" in response.headers["Content-Type"]


async def test_no_frontend(hass: HomeAssistant) -> None:
    """Test that the integration works without the frontend."""
    assert await async_setup_component(hass, DOMAIN, {})
    assert "lightener" not in hass.data.get("frontend_panels", {})


async def test_lightener_leaves_busy_lights_alone(
    hass: HomeAssistant, hass_ws_client, lights
) -> None:
    """Test that nothing gets through the Lightener to the lights being calibrated."""
    config_entry = MockConfigEntry(
        domain=DOMAIN,
        version=3,
        data={
            "friendly_name": "Test",
            "entities": {"light.on": {"brightness": {}}, "light.off": {}},
        },
    )
    config_entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(config_entry.entry_id)
    on, off, *_ = lights

    async def control(service: str, **data) -> None:
        await hass.services.async_call(
            "light", service, {"entity_id": "light.test", **data}, blocking=True
        )

    client = await hass_ws_client(hass)
    session = await send(client, "session", entity_ids=["light.on", "light.off"])
    calls = len(on.calls)

    await control("turn_on", brightness=10, transition=45)
    assert len(on.calls) == calls
    assert off.calls == []
    await control("turn_off")
    assert hass.states.get("light.on").state == "on"

    await client.send_json_auto_id(
        {"type": "unsubscribe_events", "subscription": session["id"]}
    )
    await client.receive_json()
    await hass.async_block_till_done()

    # With only one of them busy, the other one still follows.
    session = await send(client, "session", entity_ids=["light.off"])
    await control("turn_on", brightness=10)
    assert on.calls[-1]["brightness"] == 10
    assert off.calls == []
    await control("turn_off", transition=1)
    assert hass.states.get("light.on").state == "off"

    await client.send_json_auto_id(
        {"type": "unsubscribe_events", "subscription": session["id"]}
    )
    await client.receive_json()
    await hass.async_block_till_done()
    await control("turn_on", brightness=10)
    assert off.calls[-1]["brightness"] == 10
