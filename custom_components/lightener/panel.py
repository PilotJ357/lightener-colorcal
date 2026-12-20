"""The calibration panel and the commands it uses."""

from __future__ import annotations

import asyncio
import logging
from hashlib import sha256
from pathlib import Path
from typing import Any

import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.components.light import (
    ATTR_COLOR_TEMP_KELVIN,
    color_supported,
    color_temp_supported,
    get_supported_color_modes,
)
from homeassistant.components.light import DOMAIN as LIGHT_DOMAIN
from homeassistant.const import (
    ATTR_ENTITY_ID,
    CONF_ENTITIES,
    CONF_FRIENDLY_NAME,
    SERVICE_TURN_OFF,
    SERVICE_TURN_ON,
    STATE_OFF,
    STATE_ON,
)
from homeassistant.core import Context, HomeAssistant, State, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.state import async_reproduce_state

from .calibration import COLOR_CALIBRATION_SCHEMA
from .const import CONF_COLOR_CALIBRATION, DATA_BUSY, DOMAIN

_LOGGER = logging.getLogger(__name__)

PANEL_URL = "lightener"
STATIC_URL = "/lightener_static"
FRONTEND_PATH = Path(__file__).parent / "frontend"

# The tasks that are putting back the lights that were in use.
DATA_RESTORING = f"{DOMAIN}_calibration_restoring"
RESTORE_TIMEOUT = 15

# Sent to lights which were off, as most of them turn on with the last color they had.
NEUTRAL_KELVIN = 3000

ERR_IN_USE = "in_use"


async def async_setup_panel(hass: HomeAssistant) -> None:
    """Register the panel and its commands."""

    hass.data[DATA_BUSY] = set()
    hass.data[DATA_RESTORING] = set()

    websocket_api.async_register_command(hass, websocket_list)
    websocket_api.async_register_command(hass, websocket_save)
    websocket_api.async_register_command(hass, websocket_session)

    # Home Assistant can run without its frontend.
    if "frontend" not in hass.config.components:
        return

    # Imported here as they are of no use, nor installed, without the frontend.
    from homeassistant.components.http import StaticPathConfig  # noqa: PLC0415
    from homeassistant.components.panel_custom import (  # noqa: PLC0415
        async_register_panel,
    )

    # The files import each other, so a change in any of them has to change the URL of
    # them all. Otherwise browsers would mix new files with old ones after an update.
    url = f"{STATIC_URL}/{await hass.async_add_executor_job(_hash_frontend)}"

    await hass.http.async_register_static_paths(
        [StaticPathConfig(url, str(FRONTEND_PATH), True)]
    )

    await async_register_panel(
        hass,
        frontend_url_path=PANEL_URL,
        webcomponent_name="lightener-calibration-panel",
        module_url=f"{url}/panel.js",
        sidebar_title="Light calibration",
        sidebar_icon="mdi:lightbulb-group",
        require_admin=True,
    )


def _hash_frontend() -> str:
    """Return a hash of the frontend files."""
    digest = sha256()
    for path in sorted(FRONTEND_PATH.glob("*.js")):
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


@websocket_api.websocket_command({vol.Required("type"): "lightener/calibration/list"})
@websocket_api.require_admin
@callback
def websocket_list(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """List the Lightener devices with their lights and calibration."""

    registry = er.async_get(hass)

    connection.send_result(
        msg["id"],
        [
            {
                "entry_id": entry.entry_id,
                "name": entry.data.get(CONF_FRIENDLY_NAME) or entry.title,
                "entity_id": registry.async_get_entity_id(
                    "light", DOMAIN, entry.entry_id
                ),
                "lights": [
                    {
                        "entity_id": entity_id,
                        "color_calibration": config.get(CONF_COLOR_CALIBRATION) or {},
                    }
                    for entity_id, config in entry.data.get(CONF_ENTITIES, {}).items()
                ],
            }
            for entry in hass.config_entries.async_entries(DOMAIN)
        ],
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "lightener/calibration/save",
        vol.Required("entry_id"): str,
        vol.Required("entity_id"): str,
        vol.Required("color_calibration"): COLOR_CALIBRATION_SCHEMA,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def websocket_save(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Save the calibration of a light.

    `color_temp` and `rgb` are independent: the one which is not there is left as it
    is, and an empty one is removed. Returns the resulting calibration.
    """

    entry = hass.config_entries.async_get_entry(msg["entry_id"])
    entity_id = msg["entity_id"]

    if (
        entry is None
        or entry.domain != DOMAIN
        or entity_id not in entry.data.get(CONF_ENTITIES, {})
    ):
        connection.send_error(
            msg["id"],
            websocket_api.ERR_NOT_FOUND,
            "This light is not controlled by that Lightener anymore",
        )
        return

    entities = entry.data[CONF_ENTITIES]
    current = entities[entity_id].get(CONF_COLOR_CALIBRATION) or {}
    calibration = {
        key: value
        for key, value in {**current, **msg["color_calibration"]}.items()
        if value
    }
    entities = {
        **entities,
        entity_id: {**entities[entity_id], CONF_COLOR_CALIBRATION: calibration},
    }

    hass.config_entries.async_update_entry(
        entry, data={**entry.data, CONF_ENTITIES: entities}
    )
    await hass.config_entries.async_reload(entry.entry_id)

    connection.send_result(msg["id"], calibration)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "lightener/calibration/session",
        vol.Required("entity_ids"): vol.All(
            cv.entities_domain(LIGHT_DOMAIN), vol.Length(min=1)
        ),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def websocket_session(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]
) -> None:
    """Remember the state of some lights, and restore it when the subscription ends.

    It is done here, and not in the panel, because it also has to happen when the
    browser is closed, the phone gets locked or it loses its connection.

    Meanwhile, Lighteners leave these lights alone. See `LightenerLight._is_busy`.
    """

    entity_ids = set(msg["entity_ids"])
    busy: set[str] = hass.data[DATA_BUSY]
    restoring: set[asyncio.Task] = hass.data[DATA_RESTORING]

    # Otherwise we would remember the colors of the previous session.
    if restoring:
        is_closed = asyncio.Event()
        connection.subscriptions[msg["id"]] = is_closed.set
        await asyncio.wait(set(restoring), timeout=RESTORE_TIMEOUT)
        if is_closed.is_set():
            return
        del connection.subscriptions[msg["id"]]

    if entity_ids & busy:
        connection.send_error(
            msg["id"], ERR_IN_USE, "These lights are already being calibrated"
        )
        return

    busy |= entity_ids
    states = [
        state
        for entity_id in sorted(entity_ids)
        if (state := hass.states.get(entity_id)) is not None
        and state.state in (STATE_ON, STATE_OFF)
    ]
    context = connection.context(msg)

    async def restore() -> None:
        try:
            await asyncio.gather(*(_restore(hass, state, context) for state in states))
        finally:
            busy.difference_update(entity_ids)

    @callback
    def end_session() -> None:
        task = hass.async_create_task(restore(), "Restore the calibrated lights")
        restoring.add(task)
        task.add_done_callback(restoring.discard)

    connection.subscriptions[msg["id"]] = end_session
    connection.send_result(msg["id"])


async def _restore(hass: HomeAssistant, state: State, context: Context) -> None:
    """Put a light back as it was."""

    entity_id = state.entity_id
    current = hass.states.get(entity_id)

    try:
        if state.state == STATE_OFF and current and current.state == STATE_ON:
            modes = get_supported_color_modes(hass, entity_id)
            if color_supported(modes) or color_temp_supported(modes):
                await hass.services.async_call(
                    LIGHT_DOMAIN,
                    SERVICE_TURN_ON,
                    {ATTR_ENTITY_ID: entity_id, ATTR_COLOR_TEMP_KELVIN: NEUTRAL_KELVIN},
                    blocking=True,
                    context=context,
                )
            await hass.services.async_call(
                LIGHT_DOMAIN,
                SERVICE_TURN_OFF,
                {ATTR_ENTITY_ID: entity_id},
                blocking=True,
                context=context,
            )
            return

        await async_reproduce_state(hass, state, context=context)
    except (HomeAssistantError, vol.Invalid) as ex:
        _LOGGER.error("Could not restore `%s` after calibrating it: %s", entity_id, ex)
