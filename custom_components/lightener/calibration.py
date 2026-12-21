"""Per-light color calibration."""

from __future__ import annotations

import logging
from bisect import bisect_left
from collections.abc import Callable, Mapping
from statistics import median_low
from typing import Any

import voluptuous as vol
from homeassistant.components.light import (
    ATTR_COLOR_MODE,
    ATTR_COLOR_TEMP_KELVIN,
    ATTR_HS_COLOR,
    ATTR_MAX_COLOR_TEMP_KELVIN,
    ATTR_MIN_COLOR_TEMP_KELVIN,
    ATTR_RGB_COLOR,
    ATTR_RGBW_COLOR,
    ATTR_RGBWW_COLOR,
    ATTR_XY_COLOR,
    ColorMode,
)
from homeassistant.util import color as color_util

from .util import scale_ranged_value_to_int_range

_LOGGER = logging.getLogger(__name__)

MIN_KELVIN = 1000
MAX_KELVIN = 20000

# Without calibration points at the extremes, these values map to themselves.
DEFAULT_MIN_KELVIN = 1800
DEFAULT_MAX_KELVIN = 6500

RGB_CHANNELS = ("r", "g", "b")

# The attribute that defines the color in each color mode.
COLOR_ATTRIBUTES = {
    ColorMode.COLOR_TEMP: ATTR_COLOR_TEMP_KELVIN,
    ColorMode.HS: ATTR_HS_COLOR,
    ColorMode.XY: ATTR_XY_COLOR,
    ColorMode.RGB: ATTR_RGB_COLOR,
    ColorMode.RGBW: ATTR_RGBW_COLOR,
    ColorMode.RGBWW: ATTR_RGBWW_COLOR,
}

# How far a light may report from what it was sent and still count as "unchanged".
# Lights quantize colors, so an exact match can't be expected.
RGB_TOLERANCE = 3
MIRED_TOLERANCE = 1


def _curve_validator(minimum: int, maximum: int) -> Callable[[Any], dict[str, str]]:
    """Create a validator for a {"input": "output"} map of whole numbers."""

    def to_int(value: Any) -> int:
        if isinstance(value, str) and value.strip().isdecimal():
            value = int(value)
        if (
            not isinstance(value, int)
            or isinstance(value, bool)
            or not minimum <= value <= maximum
        ):
            raise vol.Invalid(
                f"{value!r} is not a whole number from {minimum} to {maximum}"
            )
        return value

    def validate(value: Any) -> dict[str, str]:
        if not isinstance(value, Mapping):
            raise vol.Invalid('expected an object like {"input": "output"}')
        return {str(to_int(k)): str(to_int(v)) for k, v in value.items()}

    return validate


COLOR_CALIBRATION_SCHEMA = vol.Schema(
    {
        vol.Optional("color_temp"): _curve_validator(MIN_KELVIN, MAX_KELVIN),
        vol.Optional("rgb"): {
            vol.Optional(channel): _curve_validator(0, 255) for channel in RGB_CHANNELS
        },
    }
)


def create_value_map(
    config: Mapping, default_min: int = 0, default_max: int = 255
) -> dict[int, int] | None:
    """Create a mapping from input values to output values with linear interpolation.

    Config is a dict of pairs {"input": "output", ...}. Returns None if it is empty.
    The defaults map to themselves, unless the configured points already reach them.
    """
    if not config:
        return None

    points = {int(k): int(v) for k, v in config.items()}

    if min(points) > default_min:
        points[default_min] = default_min
    if max(points) < default_max:
        points[default_max] = default_max

    sorted_points = sorted(points.items())
    value_map = dict(sorted_points[:1])

    for (start_in, start_out), (end_in, end_out) in zip(
        sorted_points, sorted_points[1:], strict=False
    ):
        for value in range(start_in + 1, end_in + 1):
            value_map[value] = scale_ranged_value_to_int_range(
                (start_in, end_in), (start_out, end_out), value
            )

    return value_map


class Curve:
    """A calibration curve which can be applied and reverted."""

    def __init__(self, value_map: dict[int, int]) -> None:
        """Initialize the curve from a map of consecutive input values."""
        self._map = value_map
        self._min, self._max = min(value_map), max(value_map)

        inputs: dict[int, list[int]] = {}
        for value, output in value_map.items():
            inputs.setdefault(output, []).append(value)

        # Several inputs may share an output, in which case we take the middle one.
        self._reverse = {output: median_low(v) for output, v in inputs.items()}
        self._outputs = sorted(self._reverse)

    def apply(self, value: float) -> int:
        """Return the calibrated value. Beyond the curve, its last offset is kept."""
        value = round(value)
        edge = max(self._min, min(self._max, value))
        return self._map[edge] + value - edge

    def revert(self, value: float) -> int:
        """Return the value which, once calibrated, is the closest to the given one."""
        value = round(value)

        for edge, is_beyond in (
            (self._min, value < self._outputs[0]),
            (self._max, value > self._outputs[-1]),
        ):
            if is_beyond and self._map[edge] in (self._outputs[0], self._outputs[-1]):
                candidate = edge + value - self._map[edge]
                if self.apply(candidate) == value:
                    return candidate

        index = bisect_left(self._outputs, value)
        closest = min(
            self._outputs[max(0, index - 1) : index + 1], key=lambda o: abs(o - value)
        )
        return self._reverse[closest]


class ColorCalibration:
    """Translates colors between what is requested and what a light must be sent."""

    def __init__(self, entity_id: str, config: Mapping | None) -> None:
        """Initialize the calibration. An invalid configuration is ignored."""

        try:
            config = COLOR_CALIBRATION_SCHEMA(dict(config or {}))
        except (vol.Invalid, TypeError, ValueError) as ex:
            # Older versions saved anything that was valid JSON.
            _LOGGER.error(
                "Ignoring the invalid color calibration of `%s`: %s", entity_id, ex
            )
            config = {}

        color_temp_map = create_value_map(
            config.get("color_temp", {}), DEFAULT_MIN_KELVIN, DEFAULT_MAX_KELVIN
        )
        self._color_temp = Curve(color_temp_map) if color_temp_map else None

        rgb_maps = [
            create_value_map(config.get("rgb", {}).get(channel, {}))
            for channel in RGB_CHANNELS
        ]
        self._rgb = [Curve(m) if m else None for m in rgb_maps] if any(rgb_maps) else []

        # The last color attribute sent: its name, the requested and the sent values.
        self._last: tuple[str, Any, Any] | None = None

    @property
    def is_active(self) -> bool:
        """Whether there is anything to calibrate."""
        return bool(self._color_temp or self._rgb)

    def color_temp(self, kelvin: float) -> int:
        """Return the calibrated color temperature."""
        if self._color_temp is None:
            return kelvin
        return max(MIN_KELVIN, self._color_temp.apply(kelvin))

    def rgb(self, *rgb: float) -> tuple[int, int, int]:
        """Return the calibrated red, green and blue channels."""
        if not self._rgb:
            return rgb
        return tuple(
            curve.apply(max(0, min(255, value))) if curve else value
            for curve, value in zip(self._rgb, rgb, strict=True)
        )

    def apply(self, data: Mapping[str, Any]) -> dict[str, Any]:
        """Return a copy of the turn_on data with its color calibrated."""

        data = dict(data)

        for attribute, translate in (
            (ATTR_COLOR_TEMP_KELVIN, self.color_temp),
            (ATTR_RGB_COLOR, lambda value: self.rgb(*value)),
            (ATTR_HS_COLOR, self._apply_hs),
            (ATTR_XY_COLOR, self._apply_xy),
            # The white channels are not calibrated.
            (ATTR_RGBW_COLOR, lambda value: (*self.rgb(*value[:3]), *value[3:])),
            (ATTR_RGBWW_COLOR, lambda value: (*self.rgb(*value[:3]), *value[3:])),
        ):
            if attribute in data:
                requested = data[attribute]
                data[attribute] = translate(requested)
                self._last = (attribute, requested, data[attribute])

        return data

    def _apply_hs(self, hs_color: tuple[float, float]) -> tuple[float, float]:
        """Return the calibrated hue and saturation."""
        rgb = self.rgb(*color_util.color_hs_to_RGB(*hs_color))
        # Black has no hue: it would turn into white.
        if not self._rgb or not any(rgb):
            return hs_color
        return color_util.color_RGB_to_hs(*rgb)

    def _apply_xy(self, xy_color: tuple[float, float]) -> tuple[float, float]:
        """Return the calibrated xy color."""
        rgb = self.rgb(*color_util.color_xy_to_RGB(*xy_color))
        if not self._rgb or not any(rgb):
            return xy_color
        return color_util.color_RGB_to_xy(*rgb)

    def revert(self, attributes: Mapping[str, Any]) -> dict[str, Any]:
        """Return a copy of the state attributes with the calibration taken out.

        This is the color that was requested, instead of the one the light was sent.
        """

        attributes = dict(attributes)
        color_mode = attributes.get(ATTR_COLOR_MODE)

        if color_mode == ColorMode.COLOR_TEMP:
            if self._color_temp and (kelvin := attributes.get(ATTR_COLOR_TEMP_KELVIN)):
                kelvin = (
                    self._last[1]
                    if self._shows_last(attributes)
                    else self._color_temp.revert(kelvin)
                )
                attributes[ATTR_COLOR_TEMP_KELVIN] = kelvin
                _set_color(attributes, ATTR_COLOR_TEMP_KELVIN, kelvin)
            return attributes

        if (reported := attributes.get(ATTR_RGB_COLOR)) is None:
            return attributes

        kelvin_range = _get_kelvin_range(attributes)

        if self._shows_last(attributes):
            attribute, requested, _ = self._last
            _set_color(attributes, attribute, requested)
            rgb = attributes[ATTR_RGB_COLOR]
            if color_mode == ColorMode.RGBW:
                attributes[ATTR_RGBW_COLOR] = (
                    requested
                    if attribute == ATTR_RGBW_COLOR
                    else color_util.color_rgb_to_rgbw(*rgb)
                )
            elif color_mode == ColorMode.RGBWW:
                attributes[ATTR_RGBWW_COLOR] = (
                    requested
                    if attribute == ATTR_RGBWW_COLOR
                    else color_util.color_rgb_to_rgbww(*rgb, *kelvin_range)
                )
            return attributes

        if not self._rgb:
            return attributes

        # The color was not set by us, so calculate what would result in it.
        if color_mode in (ColorMode.RGBW, ColorMode.RGBWW):
            attribute = (
                ATTR_RGBW_COLOR if color_mode == ColorMode.RGBW else ATTR_RGBWW_COLOR
            )
            if (color := attributes.get(attribute)) is not None:
                color = (*self._revert_rgb(color[:3]), *color[3:])
                attributes[attribute] = color
                _set_color(attributes, attribute, color, kelvin_range)
        elif color_mode == ColorMode.RGB:
            _set_color(attributes, ATTR_RGB_COLOR, self._revert_rgb(reported))
        else:
            # These have no intensity, so first find the one that matches full intensity.
            reported = _normalize(attributes[ATTR_RGB_COLOR])
            scale = min(
                (
                    limit / value
                    for limit, value in zip(
                        self.rgb(255, 255, 255), reported, strict=True
                    )
                    if limit and value
                ),
                default=1,
            )
            rgb = self._revert_rgb([value * scale for value in reported])
            if any(rgb):
                _set_color(attributes, ATTR_RGB_COLOR, rgb)

        return attributes

    def get_requested(self, attributes: Mapping[str, Any]) -> dict[str, Any]:
        """Return the color attribute that was requested, to apply() it again.

        It isn't always the one of the color mode: lights without a color temperature
        show whites in their own mode, but the calibration of the whites applies to them.
        """
        if self._shows_last(attributes):
            attribute, requested, _ = self._last
            return {attribute: requested}

        attribute = COLOR_ATTRIBUTES.get(attributes.get(ATTR_COLOR_MODE))
        value = self.revert(attributes).get(attribute)
        return {} if value is None else {attribute: value}

    def _shows_last(self, attributes: Mapping[str, Any]) -> bool:
        """Whether a light with these attributes shows the last color it was sent."""
        if self._last is None:
            return False

        attribute, _, sent = self._last
        color_mode = attributes.get(ATTR_COLOR_MODE)

        if color_mode == ColorMode.COLOR_TEMP:
            kelvin = attributes.get(ATTR_COLOR_TEMP_KELVIN)
            return (
                attribute == ATTR_COLOR_TEMP_KELVIN
                and bool(kelvin)
                and abs(1000000 / sent - 1000000 / kelvin) <= MIRED_TOLERANCE
            )

        if (reported := attributes.get(ATTR_RGB_COLOR)) is None:
            return False

        sent_rgb = _to_rgb(attribute, sent, _get_kelvin_range(attributes))

        # Only RGB lights keep the intensity of the color.
        if color_mode != ColorMode.RGB:
            sent_rgb, reported = _normalize(sent_rgb), _normalize(reported)

        return all(
            abs(a - b) <= RGB_TOLERANCE for a, b in zip(sent_rgb, reported, strict=True)
        )

    def _revert_rgb(self, rgb: tuple[float, ...]) -> tuple[int, int, int]:
        """Return the red, green and blue channels without the calibration."""
        return tuple(
            max(0, min(255, curve.revert(value))) if curve else round(value)
            for curve, value in zip(self._rgb, rgb, strict=True)
        )


def _get_kelvin_range(attributes: Mapping[str, Any]) -> tuple[int, int]:
    """Return the color temperatures that a light supports."""
    return (
        attributes.get(ATTR_MIN_COLOR_TEMP_KELVIN) or 2000,
        attributes.get(ATTR_MAX_COLOR_TEMP_KELVIN) or 6500,
    )


def _normalize(rgb: tuple[float, ...]) -> tuple[float, ...]:
    """Scale an RGB color to its full intensity."""
    maximum = max(rgb)
    return tuple(value * 255 / maximum for value in rgb) if maximum else tuple(rgb)


def _to_rgb(
    attribute: str, value: Any, kelvin_range: tuple[int, int] = (2000, 6500)
) -> tuple[int, int, int]:
    """Convert any color attribute to RGB."""
    if attribute == ATTR_COLOR_TEMP_KELVIN:
        return color_util.color_hs_to_RGB(*color_util.color_temperature_to_hs(value))
    if attribute == ATTR_HS_COLOR:
        return color_util.color_hs_to_RGB(*value)
    if attribute == ATTR_XY_COLOR:
        return color_util.color_xy_to_RGB(*value)
    if attribute == ATTR_RGBW_COLOR:
        return color_util.color_rgbw_to_rgb(*value)
    if attribute == ATTR_RGBWW_COLOR:
        return color_util.color_rgbww_to_rgb(*value, *kelvin_range)
    return tuple(value)


def _set_color(
    attributes: dict[str, Any],
    attribute: str,
    value: Any,
    kelvin_range: tuple[int, int] = (2000, 6500),
) -> None:
    """Set the hs, rgb and xy attributes, which lights report in every color mode."""
    rgb = _to_rgb(attribute, value, kelvin_range)
    attributes[ATTR_RGB_COLOR] = rgb
    attributes[ATTR_HS_COLOR] = (
        tuple(value) if attribute == ATTR_HS_COLOR else color_util.color_RGB_to_hs(*rgb)
    )
    attributes[ATTR_XY_COLOR] = (
        tuple(value) if attribute == ATTR_XY_COLOR else color_util.color_RGB_to_xy(*rgb)
    )
