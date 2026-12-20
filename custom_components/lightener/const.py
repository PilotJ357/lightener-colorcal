"""Constants for the Lightener component."""

DOMAIN = "lightener"

CONF_COLOR_CALIBRATION = "color_calibration"

TYPE_DIMMABLE = "dimmable"
TYPE_ONOFF = "on_off"

# The lights in use by the calibration panel. Only the panel controls them meanwhile.
DATA_BUSY = f"{DOMAIN}_calibration_busy"
