# Color Calibration Plan for Lightener Integration

## Problem

Lightener currently passes all color attributes (CCT, RGB, HS, XY, RGBW, RGBWW) identically to every sub-light — no per-light color correction exists. Different lights in a "room" may produce visibly different color temperatures or RGB hues when given the same value, resulting in non-uniform appearance.

## Goal

Add per-sub-light color calibration so that a single Lightener "room" entity produces uniform color/CCT output across all its sub-lights, even when those lights have different color characteristics.

## Design Decisions

- **One format for both phases**: Mapped curves (key:value pairs with interpolation) are the universal format. Static offsets are just 2-point maps. This avoids two code paths and a format migration between phases.
- **JSON paste for color calibration**: The brightness field stays as its existing text-area UX; only color calibration uses a JSON paste field — friendlier for external app export.
- **RGB as the base calibration space**: HS, XY, RGBW, RGBWW are handled by converting to/from RGB rather than requiring separate calibration curves per color mode. This limits the number of measurements needed.
- **Identity default**: Empty or missing `color_calibration` = pass-through. Zero behavioral change for existing users.
- **Config version 3**: Clean migration path from v2, following the established v1→v2 pattern.

## Calibration Data Format

Stored per-entity alongside `brightness` in config entry data:

```json
{
  "color_temp": { "2700": "2550", "4000": "3850", "6500": "6350" },
  "rgb": {
    "r": { "0": "0", "128": "120", "255": "242" },
    "g": { "0": "0", "255": "255" },
    "b": { "0": "0", "128": "115", "255": "230" }
  }
}
```

- **`color_temp`**: Maps requested Kelvin → corrected Kelvin for this light. Interpolated between points.
- **`rgb.r` / `rgb.g` / `rgb.b`**: Per-channel maps of requested 0–255 → corrected 0–255. Interpolated between points.
- Static offsets are expressed as 2-point maps (e.g., `{"2700":"2550","6500":"6350"}` = linear ~-150K correction).
- Full calibration sweeps from the external measurement app add more points.

### Full Config Entry Data Structure (v3)

```json
{
  "friendly_name": "Living Room",
  "entities": {
    "light.ceiling": {
      "brightness": { "80": "100" },
      "color_calibration": {
        "color_temp": { "2700": "2550", "6500": "6350" },
        "rgb": {
          "r": { "0": "0", "255": "242" },
          "g": { "0": "0", "255": "255" },
          "b": { "0": "0", "255": "230" }
        }
      }
    },
    "light.lamp": {
      "brightness": { "20": "0", "60": "100" },
      "color_calibration": {}
    }
  }
}
```

### External Measurement App Export Format (Future)

```json
{
  "device_id": "...",
  "entity_id": "light.ceiling",
  "measured_at": "2026-03-15T...",
  "color_temp": { "2700": "2550", "3000": "2850", "4000": "3850", "6500": "6350" },
  "rgb": {
    "r": { "0": "0", "64": "58", "128": "120", "192": "181", "255": "242" },
    "g": { "0": "0", "64": "64", "128": "128", "192": "192", "255": "255" },
    "b": { "0": "0", "64": "56", "128": "115", "192": "172", "255": "230" }
  }
}
```

The config flow's JSON paste field accepts the `color_temp`/`rgb` subset directly.

---

## Phase 1 — MVP: CCT + RGB Mapping

### Step 1: Add `CONF_COLOR_CALIBRATION` constant
- File: `custom_components/lightener/const.py`
- Add `CONF_COLOR_CALIBRATION = "color_calibration"` alongside existing constants.

### Step 2: Generalize interpolation functions
- File: `custom_components/lightener/light.py`
- Extract `prepare_brightness_config` / `create_brightness_map` into a generic `create_value_map(config, input_range, output_range)` that works for any numeric range.
- CCT range: ~1800–6500 Kelvin. RGB channel range: 0–255.
- Existing brightness functions become thin wrappers around the generic version.

### Step 3: Extend `LightenerControlledLight`
- File: `custom_components/lightener/light.py`
- Add `self.color_temp_map`, `self.rgb_r_map`, `self.rgb_g_map`, `self.rgb_b_map`.
- Add `translate_color_temp(kelvin) → int` and `translate_rgb(r, g, b) → tuple[int, int, int]`.
- All maps default to `None` (identity/pass-through) if no calibration data is configured.

### Step 4: Intercept color in `async_turn_on()`
- File: `custom_components/lightener/light.py`
- After `entity_data = data.copy()`, apply per-entity color transforms before sending.
- Handle `color_temp_kelvin`, `color_temp` (mireds), and `rgb_color`.
- All other color attributes pass through unchanged in Phase 1.

### Step 5: Add JSON paste field to config flow
- File: `custom_components/lightener/config_flow.py`
- Add a `color_calibration` field to `async_step_light_configuration()`.
- Parse and validate JSON: check valid categories (`color_temp`, `rgb`), numeric string pairs, valid ranges.
- Store under `entities.{id}.color_calibration`.

### Step 6: Bump config entry to v3 + migration
- File: `custom_components/lightener/__init__.py`, `custom_components/lightener/config_flow.py`
- Add v2→v3 migration: adds empty `color_calibration: {}` to each entity.
- Update `LightenerConfigFlow.VERSION` to `3`.

### Step 7: Update translations
- Files: `translations/en.json`, `translations/pt-BR.json`, `translations/sk.json`
- Add `data` and `data_description` entries for the color calibration JSON paste field.

### Step 8: Phase 1 tests
- Test `translate_color_temp()` interpolation.
- Test `translate_rgb()` per-channel correction.
- Test `async_turn_on()` sends corrected `color_temp_kelvin` per sub-light.
- Test `async_turn_on()` sends corrected `rgb_color` per sub-light.
- Test uncalibrated sub-lights still pass through unchanged.
- Test v2→v3 migration.
- Test config flow validation of JSON calibration data.

---

## Phase 2 — Full Color Mode Coverage + Reverse Mapping

> **Status:** done, except for the `w`/`ww` maps of step 10 and the measurement app of step 12. See `custom_components/lightener/calibration.py`.

### Step 9: HS/XY color support
When `hs_color` or `xy_color` is in `entity_data`, convert to RGB via HA's `homeassistant.util.color` utilities, apply RGB calibration maps, and convert back. No separate HS/XY calibration curves needed.

### Step 10: RGBW/RGBWW support
Apply RGB calibration to the RGB channels of `rgbw_color` and `rgbww_color`. Add optional `w` and `ww` channel maps for the white channels.

### Step 11: Reverse color calculation in `async_update_group_state()`
Build reverse color maps (same pattern as `create_reverse_brightness_map`) to translate sub-light reported colors back to Lightener "virtual" colors. Ensures the Lightener entity reports the user's requested color, not the corrected per-light color.

### Step 12: External measurement app integration
Define the full JSON export schema. Config flow accepts the app's export directly (or the `color_temp`/`rgb` subset).

### Step 13: Phase 2 tests
Add RGBW/RGBWW calibration tests, HS/XY conversion tests, reverse color calculation tests.

---

## Verification Checklist

- [ ] Existing test suite passes with no regressions (`pytest tests/`)
- [ ] Phase 1 tests pass for CCT and RGB mapping interpolation
- [ ] Per-sub-light color correction verified in `async_turn_on`
- [ ] Identity behavior confirmed for uncalibrated lights
- [ ] v2→v3 migration tested
- [ ] Config flow validation tested for JSON calibration data
- [ ] Linted with `flake8` and formatted with `black .`
- [ ] Manual test: 2+ lights with different color characteristics, calibration offsets applied
- [ ] Manual test: uncalibrated lights work identically to before
