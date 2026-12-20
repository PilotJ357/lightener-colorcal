"""The calibration panel and the commands it uses."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.const import CONF_ENTITIES, CONF_FRIENDLY_NAME
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.loader import async_get_integration

from .calibration import COLOR_CALIBRATION_SCHEMA
from .const import CONF_COLOR_CALIBRATION, DOMAIN

PANEL_URL = "lightener"
STATIC_URL = "/lightener_static"


async def async_setup_panel(hass: HomeAssistant) -> None:
    """Register the panel and its commands."""

    websocket_api.async_register_command(hass, websocket_list)
    websocket_api.async_register_command(hass, websocket_save)

    # Home Assistant can run without its frontend.
    if "frontend" not in hass.config.components:
        return

    # Imported here as they are of no use, nor installed, without the frontend.
    from homeassistant.components.http import StaticPathConfig  # noqa: PLC0415
    from homeassistant.components.panel_custom import (  # noqa: PLC0415
        async_register_panel,
    )

    await hass.http.async_register_static_paths(
        [StaticPathConfig(STATIC_URL, str(Path(__file__).parent / "frontend"), False)]
    )

    # The version makes browsers load the new files after an update.
    integration = await async_get_integration(hass, DOMAIN)

    await async_register_panel(
        hass,
        frontend_url_path=PANEL_URL,
        webcomponent_name="lightener-calibration-panel",
        module_url=f"{STATIC_URL}/panel.js?v={integration.version}",
        sidebar_title="Light calibration",
        sidebar_icon="mdi:lightbulb-group",
        require_admin=True,
    )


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
    """Replace the calibration of a light."""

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
    entities = {
        **entities,
        entity_id: {
            **entities[entity_id],
            CONF_COLOR_CALIBRATION: msg["color_calibration"],
        },
    }

    hass.config_entries.async_update_entry(
        entry, data={**entry.data, CONF_ENTITIES: entities}
    )
    await hass.config_entries.async_reload(entry.entry_id)

    connection.send_result(msg["id"])
